import http from 'node:http';
import path from 'node:path';
import { readFileSync, existsSync, createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createAuth } from './auth.mjs';
import { currentUser, withUser, dataDirectory } from './user-context.mjs';
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { ROOT, DEFAULT_CONFIG, validateConfig } from './config.mjs';
import { catalog, KartEnvironment } from './simulator.mjs';
import { atomicJson, readJson, taskDir, loadTasks, publicSettings, saveSettings } from './storage.mjs';
import { callModel, analyzeTask } from './coach.mjs';
import { importReplay, replayList, replayDir, getReplay, repackReplay, exportSimulationKsv, REPLAY_LIMIT } from './replays.mjs';
import { isTechniqueMode, validateTechnique } from './techniques.mjs';
import { BRANCH_EXIT_MODE, validateBranchPolicy } from './branch-exit.mjs';
import { EXIT_DRIVE_MODE, validateExitWeights } from './exit-control.mjs';
import { FREE_DRIVE_MODE, validateFreeDrive } from './free-drive.mjs';
import { FreshPolicy } from './fresh-policy.mjs';
import { MATCHED_DRIFT_MODE } from './matched-drift.mjs';
import { FRESH_NITRO_MODE, CONTINUOUS_NITRO_MODE, usesFreshPolicy } from './fresh-nitro.mjs';
import { createRecordedEnvironment } from './recording.mjs';
import { isStateRaceMode, STATE_PREVIEW_MODE, validateStateRace, validatePreview } from './state-race-policy.mjs';
import { canUpgradeStockSetup, isStockBlackKnightSetup } from './technique-environment.mjs';
import { NITRO_MODE } from './nitro-cycle.mjs';
import { controlDocument, controlsCsv } from '../public/controls.js';

const activeStates = new Set(['running', 'loading', 'evaluating', 'pausing', 'stopping']);
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const MAX_WORKERS = Math.max(1, Math.min(2, Number(process.env.KART_AI_WORKERS) || availableParallelism() - 2));
const workerHeapMb = Number(process.env.KART_AI_WORKER_HEAP_MB);
const resourceLimits = Number.isInteger(workerHeapMb) && workerHeapMb > 0
  ? { maxOldGenerationSizeMb: workerHeapMb }
  : undefined;

const isFreshMode=mode=>usesFreshPolicy(mode)||mode===MATCHED_DRIFT_MODE;
const isSpecialMode = mode => isTechniqueMode(mode) || mode === FREE_DRIVE_MODE || mode === EXIT_DRIVE_MODE || mode === BRANCH_EXIT_MODE;

function validateTrainingConfig(input) {
  const config = validateConfig(input);
  if (input.trainingMode && !isSpecialMode(input.trainingMode) && !isFreshMode(input.trainingMode) && !isStateRaceMode(input.trainingMode))
    throw new Error('不支持的训练模式');
  if (isSpecialMode(input.trainingMode) || isFreshMode(input.trainingMode) || isStateRaceMode(input.trainingMode)) config.trainingMode = input.trainingMode;
  if (input.vehicleSetup !== undefined) {
    if (!isStockBlackKnightSetup(input.vehicleSetup) || config.vehicleId !== 1574 ||
        config.trainingMode !== STATE_PREVIEW_MODE)
      throw new Error('原厂物理配置只支持黑骑士迅的物理预演模式');
    config.vehicleSetup = input.vehicleSetup;
  }
  if(config.trainingMode===STATE_PREVIEW_MODE&&config.referenceId) throw new Error('物理预演使用实时赛道状态，请清除参考录像');
  if(isFreshMode(config.trainingMode) && config.referenceId) throw new Error('从零训练不使用玩家录像');
  const rate = input.timePenaltyPerSecond;
  if (rate === undefined) return config;
  if (!Number.isFinite(rate) || rate < 0 || rate > 10)
    throw new Error('timePenaltyPerSecond 必须是 0–10 之间的数值');
  return { ...config, timePenaltyPerSecond: rate };
}

export async function createLabServer(options = {}) {
  const auth = createAuth(options);
  const localRunStatusUrl = auth.online ? '' : (options.localRunStatusUrl ?? process.env.KART_AI_LOCAL_RUN_STATUS_URL);
  const tasks = new Map(), workers = new Map(), live = new Map(), clients = new Set(), loadedUsers = new Set();
  const ownTasks = () => [...tasks.values()].filter(t => t.owner === currentUser());
  const assignOwner = task => Object.defineProperty(task, "owner", { value: currentUser() });
  function ensureUser() {
    if (loadedUsers.has(currentUser())) return;
    for (const task of loadTasks().values()) tasks.set(task.id, assignOwner(task));
    loadedUsers.add(currentUser());
  }
  if (!auth.online) ensureUser();
  function checkQuota(creating = true) {
    if (creating && auth.online && ownTasks().length >= 50) throw Object.assign(new Error("每个账号最多保存 50 个任务"), { status: 429 });
    if (auth.online && ownTasks().filter(t => activeStates.has(t.status) || t.status === "queued").length >= 2)
      throw Object.assign(new Error("每个账号同时最多运行或排队 2 个任务，请先暂停已有任务"), { status: 429 });
  }
  let closing = false;
  const resources = await catalog();
  const publicTask = t => ({ ...t, hasModel: existsSync(path.join(taskDir(t.id), 'latest.json')),
    hasBest: existsSync(path.join(taskDir(t.id), 'best.json')),
    hasBestReplay: existsSync(path.join(taskDir(t.id), 'best-replay.json')),
    hasReplay: ['best-replay.json', 'latest-replay.json', 'live-replay.json'].some(f => existsSync(path.join(taskDir(t.id), f))) });
  const persist = task => { task.updatedAt = new Date().toISOString(); atomicJson(path.join(taskDir(task.id), 'task.json'), task); };
  function broadcast(task) {
    const payload = `data: ${JSON.stringify({ type: 'task', task: publicTask(task) })}\n\n`;
    for (const client of clients) {
      if (client.destroyed || client.writableEnded) { clients.delete(client); continue; }
      if (client.owner !== task.owner) continue;
      if (client.writableLength > 1024 * 1024) { client.destroy(); clients.delete(client); }
      else client.write(payload);
    }
  }
  function patch(task, value) { Object.assign(task, value); persist(task); broadcast(task); }
  function pump() {
    if (closing) return;
    while (workers.size < MAX_WORKERS) {
      const task = [...tasks.values()].find(t => t.status === 'queued'); if (!task) break;
      withUser(task.owner, () => {
      patch(task, { status: 'loading', message: '正在加载赛道、车辆和训练模型' });
      const own = path.join(taskDir(task.id), 'latest.json');
      const checkpointFile = task.pendingEvaluation ? path.join(taskDir(task.id), `${task.pendingEvaluation.checkpoint}.json`) : existsSync(own) ? own : task.parentId
        ? path.join(taskDir(task.parentId), task.parentCheckpoint === 'best' ? 'best.json' : 'latest.json') : null;
      let worker;
      live.delete(task.id);
      try {
        const workerFile = isStateRaceMode(task.config.trainingMode) ? './state-race-worker.mjs' : task.config.trainingMode===MATCHED_DRIFT_MODE ? './matched-drift-worker.mjs' : [FREE_DRIVE_MODE, EXIT_DRIVE_MODE, BRANCH_EXIT_MODE].includes(task.config.trainingMode) ? './free-drive-worker.mjs' : isTechniqueMode(task.config.trainingMode) ? './technique-worker.mjs' :
          task.pendingEvaluation ? './evaluation-worker.mjs' : './worker.mjs';
        worker = new Worker(new URL(workerFile, import.meta.url), { workerData: { task, checkpointFile },
          env: { ...process.env, KART_AI_DATA: dataDirectory() },
          resourceLimits,
          execArgv: ['--import', fileURLToPath(new URL('./bootstrap.mjs', import.meta.url))] });
      } catch (e) { patch(task, { status: 'failed', message: e.message }); return; }
      workers.set(task.id, worker);
      let terminalPatch;
      worker.on('message', event => {
        if (event.live) live.set(task.id, event.live);
        if (event.type === 'error') terminalPatch = { status: 'failed', message: event.message };
        if (event.type === 'done') terminalPatch = event.patch;
        if (event.type === 'progress') {
          const value = event.patch;
          if (['pausing', 'stopping'].includes(task.status)) { delete value.status; delete value.message; }
          patch(task, value);
        }
      });
      worker.on('error', error => { terminalPatch = { status: 'failed', message: error.message }; });
      worker.on('exit', code => {
        workers.delete(task.id);
        // Publish paused/completed only after the old worker releases its slot.
        // A resume request may arrive immediately after the browser sees paused.
        patch(task, { ...(terminalPatch || { status: 'failed', message: `训练进程意外退出（${code}），最近检查点已保留` }), pendingEvaluation: null });
        pump();
      });
      });
    }
  }
  function getTask(id) { const task = tasks.get(id); if (!task || task.owner !== currentUser()) throw Object.assign(new Error('任务不存在'), { status: 404 }); return task; }
  function makeTask(config, name, parent = {}) {
    const task = { id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, name: String(name || `${resources.tracks.find(t => t.id === config.trackId)?.name} · PPO`).slice(0, 100),
      config, ...parent, status: 'queued', message: '等待训练槽位', createdAt: new Date().toISOString(),
      steps: 0, iteration: 0, episodes: 0, bestMs: null, evaluation: null, history: [], trainedMs: 0 };
    tasks.set(task.id, assignOwner(task)); persist(task); return task;
  }
  async function body(req) {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('需要 application/json'), { status: 415 });
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) throw Object.assign(new Error('请求超过 4 MB'), { status: 413 }); chunks.push(chunk); }
    let value; try { value = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new Error('JSON 格式不正确'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要 JSON 对象');
    return value;
  }
  const json = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const frameSource = localRunStatusUrl ? '; frame-src http://127.0.0.1:8792' : '';
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" + frameSource);
    try {
      auth.checkRequest(req);
      const route = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && route === '/api/health') return json(res, { ok: true, online: auth.online });
      if (req.method === 'POST' && route === '/api/session' && auth.online) return json(res, await auth.exchange(req, res));
      if (req.method === 'GET' && ['/', '/index.html', '/app.js', '/controls.js', '/style.css'].includes(route)) {
        const file = path.join(ROOT, 'public', route === '/' ? 'index.html' : route.slice(1));
        res.setHeader('Content-Type', MIME[path.extname(file)]); res.end(readFileSync(file)); return;
      }
      if (!route.startsWith('/api/')) return json(res, { error: '没有这个地址' }, 404);
      const user = await auth.identify(req);
      await withUser(user.owner, async () => { ensureUser(); await handleRequest(req, res, user); });
    } catch (e) { if (!res.headersSent) json(res, { error: e.code === 'ENOENT' ? '文件不存在' : e.message }, e.code === 'ENOENT' ? 404 : e.status || 400); else res.end(); }
  });
  async function handleRequest(req, res, user) {
      const url = new URL(req.url, 'http://localhost'), route = url.pathname;
      if (req.method === 'GET' && route === '/api/state') return json(res, { resources, defaults: DEFAULT_CONFIG,
        tasks: ownTasks().map(publicTask).reverse(), replays: replayList(), settings: publicSettings(), capacity: MAX_WORKERS, online: auth.online, user: { name: user.name },
        ...(localRunStatusUrl ? { localRun: true } : {}) });
      if (req.method === 'GET' && route === '/api/local-run' && localRunStatusUrl) {
        try {
          const upstream = await fetch(localRunStatusUrl, { signal: AbortSignal.timeout(2500), redirect: 'error' });
          if (upstream.ok) return json(res, await upstream.json());
        } catch {}
        return json(res, { error: '暂时无法读取本轮训练' }, 503);
      }
      if (req.method === 'POST' && route === '/api/replays/import') {
        if (auth.online && replayList().length >= 30) throw Object.assign(new Error('每个账号最多保存 30 份录像'), { status: 429 });
        if (req.headers['content-type'] !== 'application/octet-stream') throw new Error('录像请以二进制文件上传');
        let size = 0; const chunks = [];
        for await (const chunk of req) {
          size += chunk.length; if (size > REPLAY_LIMIT) throw Object.assign(new Error('录像不能超过 8 MB'), { status: 413 });
          chunks.push(chunk);
        }
        return json(res, importReplay(Buffer.concat(chunks), url.searchParams.get('name') || 'replay.ksv'), 201);
      }
      const replayMatch = /^\/api\/replays\/([a-f0-9]{24})\/(dataset|original|repack)$/.exec(route);
      if (req.method === 'GET' && replayMatch) {
        const [, id, type] = replayMatch;
        if (type === 'dataset') {
          res.setHeader('Content-Disposition', `attachment; filename="${id}-trajectory.json"`);
          return json(res, getReplay(id));
        }
        const bytes = type === 'repack' ? repackReplay(id) : readFileSync(path.join(replayDir(id), 'original.ksv'));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${id}-${type}.ksv"` });
        return res.end(bytes);
      }
      if (req.method === 'GET' && route === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.owner = currentUser();
        res.write(': connected\n\n'); clients.add(res);
        const timer = setInterval(async () => {
          try { await auth.identify(req); if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n'); } catch { res.end(); clients.delete(res); clearInterval(timer); }
        }, 15000);
        req.on('close', () => { clearInterval(timer); clients.delete(res); }); return;
      }
      if (req.method === 'GET' && route === '/api/settings') return json(res, publicSettings());
      if (req.method === 'POST' && route === '/api/settings') return json(res, saveSettings(await body(req)));
      if (req.method === 'POST' && route === '/api/settings/test') {
        await body(req); return json(res, await callModel([{ role: 'user', content: '请只回复：连接成功。' }]));
      }
      if (req.method === 'POST' && route === '/api/tasks') {
        checkQuota();
        const input = await body(req), config = validateTrainingConfig(input.config || {});
        const track = resources.tracks.find(t => t.id === config.trackId);
        if (!track?.available) throw new Error(track?.reason || '赛道不可训练');
        // Validate the reference before queueing, so a wrong map/rider fails in the form.
        if (config.referenceId) await KartEnvironment.create(config);
        const parent = {};
        if ((isSpecialMode(config.trainingMode)||config.trainingMode===MATCHED_DRIFT_MODE||isStateRaceMode(config.trainingMode)) && !input.parentId) throw new Error('技巧专项需要选择起始模型');
        if (input.parentId) {
          const source = getTask(input.parentId);
          if (source.config.trainingMode !== config.trainingMode &&
              !(config.trainingMode === NITRO_MODE && isTechniqueMode(source.config.trainingMode)) &&
              !(config.trainingMode === FREE_DRIVE_MODE && source.config.trainingMode === NITRO_MODE) &&
              !(config.trainingMode === EXIT_DRIVE_MODE && source.config.trainingMode === FREE_DRIVE_MODE) &&
              !(config.trainingMode === BRANCH_EXIT_MODE && source.config.trainingMode === EXIT_DRIVE_MODE) &&
              !(config.trainingMode===MATCHED_DRIFT_MODE&&source.config.trainingMode===FRESH_NITRO_MODE) &&
              !(config.trainingMode===CONTINUOUS_NITRO_MODE&&isFreshMode(source.config.trainingMode)) &&
              !(isStateRaceMode(config.trainingMode)&&(!source.config.trainingMode||isTechniqueMode(source.config.trainingMode)||isStateRaceMode(source.config.trainingMode))))
            throw new Error('所选起始模型与训练模式不匹配');
          for (const key of ['trackId', 'vehicleId', 'laps', 'referenceId', 'referencePlayer']) if (source.config[key] !== config[key]) throw new Error(`继承任务必须保持 ${key} 一致`);
          if (source.config.vehicleSetup && source.config.vehicleSetup !== config.vehicleSetup &&
              !canUpgradeStockSetup(source.config.vehicleSetup, config.vehicleSetup))
            throw new Error('继承原厂参数模型时需使用相同车辆配置');
          if(isStateRaceMode(config.trainingMode)) config.guidance=source.technique?.baseGuidance??source.config.guidance;
          parent.parentId = source.id; parent.parentCheckpoint = input.parentCheckpoint === 'best' ? 'best' : 'latest';
          if (!existsSync(path.join(taskDir(source.id), `${parent.parentCheckpoint}.json`))) throw new Error('来源任务尚未保存这个检查点');
        }
        const task = makeTask(config, input.name, parent); pump(); return json(res, publicTask(task), 201);
      }
      if (req.method === 'POST' && route === '/api/models/import') {
        checkQuota();
        const input = await body(req), checkpoint = input.checkpoint;
        const config = validateTrainingConfig(checkpoint?.config || {});
        if (isSpecialMode(config.trainingMode)) validateTechnique(checkpoint.technique, config);
        if (isStateRaceMode(config.trainingMode)) checkpoint.stateRace=validateStateRace(checkpoint.stateRace);
        if (config.trainingMode===STATE_PREVIEW_MODE) checkpoint.preview=validatePreview(checkpoint.preview);
        if ([FREE_DRIVE_MODE, EXIT_DRIVE_MODE, BRANCH_EXIT_MODE].includes(config.trainingMode)) validateFreeDrive(checkpoint.freeDrive?.weights,checkpoint.freeDrive?.cadence);
        if ([EXIT_DRIVE_MODE, BRANCH_EXIT_MODE].includes(config.trainingMode)) validateExitWeights(checkpoint.freeDrive?.exitWeights);
        if (config.trainingMode === BRANCH_EXIT_MODE) validateBranchPolicy(checkpoint.freeDrive?.branchPolicy);
        const env = await (isFreshMode(config.trainingMode)||isStateRaceMode(config.trainingMode)?createRecordedEnvironment(config):KartEnvironment.create(config));
        const { assertCompatible, Policy } = await import('./policy.mjs');
        assertCompatible(checkpoint, env.signature);
        const policy = new (isFreshMode(config.trainingMode)?FreshPolicy:Policy)(config, checkpoint.policy); policy.dispose();
        // External optimizer state is not trusted. Imported weights begin a new local experiment.
        delete checkpoint.policy.optimizer;
        const task = makeTask(config, input.name || '导入模型'); task.status = 'paused'; task.signature = env.signature; task.message = '模型已导入，点击继续训练或新建继承任务';
        checkpoint.taskId = task.id; checkpoint.progress = { steps: 0, iteration: 0, episodes: 0, bestMs: null, history: [], evaluation: null, trainedMs: 0 };
        atomicJson(path.join(taskDir(task.id), 'latest.json'), checkpoint); persist(task); broadcast(task);
        return json(res, publicTask(task), 201);
      }
      const match = /^\/api\/tasks\/([a-z0-9-]+)(?:\/(\w+))?$/.exec(route);
      if (match) {
        const task = getTask(match[1]), action = match[2];
        if (req.method === 'GET' && !action) return json(res, publicTask(task));
        if (req.method === 'GET' && action === 'live') return json(res, live.get(task.id) || null);
        if (req.method === 'GET' && action === 'actions') {
          const kind = url.searchParams.get('kind') === 'best' ? 'best' : 'latest';
          let file = path.join(taskDir(task.id), `${kind}-replay.json`);
          if (kind === 'latest' && !existsSync(file)) file = path.join(taskDir(task.id), 'live-replay.json');
          if (!existsSync(file)) return json(res, { error: '尚无按键记录，请先训练或运行模型试跑' }, 404);
          let document;
          try { document = controlDocument(readJson(file), { taskId: task.id, replayKind: kind }); }
          catch (e) { return json(res, { error: e.message }, 409); }
          const csv = url.searchParams.get('format') === 'csv';
          res.setHeader('Content-Disposition', `attachment; filename="AI-${task.id}-${kind}-actions.${csv ? 'csv' : 'json'}"`);
          if (!csv) return json(res, document);
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          return res.end(controlsCsv(document));
        }
        if (req.method === 'GET' && ['ksv', 'watch'].includes(action)) {
          const kind = url.searchParams.get('kind') === 'best' ? 'best' : 'latest';
          let file = path.join(taskDir(task.id), `${kind}-replay.json`);
          if (kind === 'latest' && !existsSync(file)) file = path.join(taskDir(task.id), 'live-replay.json');
          if (!existsSync(file)) return json(res, { error: '尚无可导出的实际轨迹，请先完成一轮训练或评估' }, 404);
          const source = readFileSync(file), version = createHash('sha256').update(source).digest('hex');
          if (url.searchParams.has('version') && url.searchParams.get('version') !== version)
            return json(res, { error: '这局记录已被新的试跑替换，请重新打开任务结果再导出录像。当前按键 JSON / CSV 仍对应页面里的这局。' }, 409);
          const bytes = exportSimulationKsv(JSON.parse(source));
          if (action === 'watch') {
            if (auth.online) return json(res, { error: '游戏播放链接仅用于本机版' }, 404);
            if (bytes.length > 65536) return json(res, { error: '录像较大，请下载 .ksv 后在游戏里导入' }, 413);
            const host = req.headers.host?.startsWith('localhost') ? 'localhost' : '127.0.0.1';
            const game = new URL(`http://${host}:8780/`);
            game.hash = 'ai-replay=' + Buffer.from(bytes).toString('base64url');
            res.writeHead(302, { Location: game.href }); return res.end();
          }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="AI-${task.config.trackId}-${task.id}-${kind}.ksv"` });
          return res.end(bytes);
        }
        if (req.method === 'GET' && ['model', 'replay', 'log'].includes(action)) {
          const kind = url.searchParams.get('kind') === 'best' ? 'best' : 'latest';
          let name = action === 'model' ? `${kind}.json` : action === 'replay' ? `${kind}-replay.json` : 'episodes.jsonl';
          if (action === 'replay' && !existsSync(path.join(taskDir(task.id), name)) && kind !== 'best') name = 'live-replay.json';
          const file = path.join(taskDir(task.id), name);
          if (!existsSync(file)) return json(res, { error: kind === 'best' ? '尚无完整完赛的最佳记录' : '尚未生成文件，请等待一轮训练或评估' }, 404);
          res.setHeader('Content-Type', action === 'log' ? 'application/x-ndjson' : 'application/json');
          if (action !== 'replay' || url.searchParams.get('download')) res.setHeader('Content-Disposition', `attachment; filename="${task.id}-${name}"`);
          if (action === 'replay') {
            const bytes = readFileSync(file);
            return json(res, { ...JSON.parse(bytes), artifactId: createHash('sha256').update(bytes).digest('hex') });
          }
          createReadStream(file).on('error', () => res.destroy()).pipe(res); return;
        }
        if (req.method === 'POST' && action === 'coach') {
          const input = await body(req); const result = await analyzeTask(task, String(input.question || ''));
          atomicJson(path.join(taskDir(task.id), 'coach.json'), { ...result, createdAt: new Date().toISOString(), steps: task.steps });
          return json(res, result);
        }
        if (req.method === 'POST' && action === 'evaluate') {
          const input = await body(req);
          if (workers.has(task.id) || task.status === 'queued') throw new Error('请先暂停当前任务，再运行模型试跑');
          checkQuota(false);
          const checkpoint = input.kind === 'best' ? 'best' : 'latest';
          if (!existsSync(path.join(taskDir(task.id), `${checkpoint}.json`))) return json(res, { error: '尚无这个模型，请先完成一轮训练' }, 404);
          patch(task, { pendingEvaluation: { checkpoint, returnStatus: task.status === 'completed' ? 'completed' : 'paused' },
            status: 'queued', message: '等待模型试跑；不会更新权重或增加训练步数' });
          pump(); return json(res, publicTask(task));
        }
        if (req.method === 'POST' && action === 'control') {
          const input = await body(req), worker = workers.get(task.id);
          if (['pause', 'stop'].includes(input.action)) {
            if (worker && activeStates.has(task.status)) {
              patch(task, { status: input.action === 'pause' ? 'pausing' : 'stopping', message: '正在保存检查点…' });
              worker.postMessage({ type: input.action });
            } else if (task.status === 'queued') patch(task, { status: input.action === 'pause' ? 'paused' : 'stopped', message: '已从训练队列移出' });
            else throw new Error('这个任务当前没有运行');
          } else if (input.action === 'resume') {
            checkQuota(false);
            if (worker || task.status === 'queued') throw new Error('任务已经在运行或排队');
            if (task.steps >= task.config.totalSteps) task.config = validateTrainingConfig({ ...task.config, totalSteps: task.config.totalSteps + (input.extraSteps || 50000) });
            patch(task, { status: 'queued', pendingEvaluation: null, message: '等待训练槽位' }); pump();
          } else throw new Error('不支持的任务操作');
          return json(res, publicTask(task));
        }
      }
      return json(res, { error: '没有这个地址' }, 404);
  }
  async function shutdown() {
    if (closing) return; closing = true;
    for (const client of clients) client.end();
    server.close(); auth.close();
    await Promise.all([...workers.values()].map(worker => new Promise(resolve => {
      const timer = setTimeout(() => { worker.terminate().then(resolve); }, 15000);
      worker.once('exit', () => { clearTimeout(timer); resolve(); }); worker.postMessage({ type: 'pause' });
    })));
  }
  return { server, shutdown };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log('正在检查 KartSim 资源…');
  try {
    const app = await createLabServer(); const port = Number(process.env.PORT || 8790);
    app.server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。可设置 PORT=8791 后再启动。` : error.message); process.exitCode = 1; });
    app.server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Kart AI Lab 已启动：http://127.0.0.1:${port}\n按 Ctrl+C 保存并暂停所有训练。`));
    process.once('SIGINT', () => app.shutdown()); process.once('SIGTERM', () => app.shutdown());
  } catch (e) { console.error(`无法启动：${e.message}\n请确认旁边的 KartSim 目录和 client/node_modules 已安装。`); process.exitCode = 1; }
}
