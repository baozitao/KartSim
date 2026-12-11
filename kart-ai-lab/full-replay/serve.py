import csv
from functools import lru_cache
from http.server import ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import re
import shutil
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from threading import Lock
from urllib.parse import parse_qs, urlsplit


HERE = Path(__file__).resolve().parent
WEBCLONE = Path('/opt/kartsim/kart-train/webclone')
RECORDINGS = Path('/recordings')
RUNS = RECORDINGS / 'recovery-runs'
DEFAULT_REPLAY = '37802'
RECORD_NAME = re.compile(r'(\d{5,})-(\d+\.\d{3})s\.ksv')


def replace_once(path, old, new):
    source = path.read_text(encoding='utf-8')
    if source.count(old) != 1:
        raise ValueError(f'播放器版本不匹配：{path.name}')
    path.write_text(source.replace(old, new), encoding='utf-8')


def recorded_races():
    for stage in ('step1', 'step2'):
        for record in sorted((RUNS / stage / 'records').glob('*.ksv')):
            match = RECORD_NAME.fullmatch(record.name)
            if match:
                round_id, seconds = match.groups()
                yield stage, round_id, round(float(seconds) * 1000), record


def available_replays(records):
    for stage, round_id, elapsed_ms, record in records:
        trace = RECORDINGS / f'telemetry-{stage}-{round_id}.json'
        proof = RUNS / stage / f'replay-proof-{round_id}.json'
        actions = Path(f'{record}.actions.json')
        if all(path.is_file() for path in (trace, proof, actions)):
            yield stage, round_id, elapsed_ms, record, actions, trace, proof


def training_status():
    records = list(recorded_races())
    replays = sorted(available_replays(records), key=lambda race: race[2])
    stage, rows = 'step2', []
    for name in ('step2', 'step1'):
        progress = RUNS / name / 'progress.csv'
        if progress.is_file():
            stage = name
            with progress.open(newline='') as source:
                rows = [row for row in csv.DictReader(source) if row.get('hours') and row.get('fps') is not None]
            break
    evaluations = [row for row in rows if row.get('race_outcome')]
    finished = [round(float(row['race_s']) * 1000) for row in evaluations[-10:]
                if row['race_outcome'] == 'finished' and row.get('race_s')]
    latest = evaluations[-1] if evaluations else {}
    latest_ms = round(float(latest['race_s']) * 1000) if latest.get('race_outcome') == 'finished' and latest.get('race_s') else None
    return {
        'stage': stage,
        'hours': float(rows[-1]['hours']) if rows else None,
        'bestMs': min((race[2] for race in records), default=None),
        'latestMs': latest_ms,
        'medianMs': round(median(finished)) if finished else None,
        'replays': [{'id': f'{stage}-{round_id}', 'timeMs': elapsed_ms} for stage, round_id, elapsed_ms, *_ in replays],
    }


def build_player(target):
    races = list(available_replays(recorded_races()))
    if not races:
        raise ValueError('没有找到含 KSV、动作、集气和复跑校验文件的完整回放')
    viewer = target / 'race-viewer'
    shutil.copytree(WEBCLONE / 'race-viewer', viewer)
    shutil.copytree(WEBCLONE / 'race', target / 'race')
    with (viewer / 'style.css').open('a', encoding='utf-8') as styles:
        styles.write((HERE / 'embedded.css').read_text(encoding='utf-8'))
    page = viewer / 'index.html'
    replace_once(page,
                 '  <a class="back-link" href="/" style="position:fixed;right:14px;bottom:12px;z-index:99999;padding:8px 12px;background:#163042;color:white;border-radius:8px;text-decoration:none">返回训练面板</a>\n', '')
    replace_once(page, '<span>真实物理比赛回放 · 原版赛车、车手与动作</span>',
                 '<span><a style="color:inherit" href="http://127.0.0.1:8790/#local-run">返回训练工作台</a></span>')
    replace_once(page, '<div><b>隐藏机制</b><span', '<div><b>驾驶状态</b><span')
    replace_once(viewer / 'index.html',
                 'title="漂移时长来自录像；集气进度按持续时间估算"><span data-provenance="估">漂移集气</span>',
                 'title="每 32 毫秒记录的集气槽与氮气库存"><span data-provenance="实">集气槽</span>')
    script = viewer / 'viewer.js'
    replace_once(script, "    : solo ? 'AI 单车计时' : `${participants.length} 个 AI，同场竞速`;",
                 "    : solo ? 'AI 单车计时' : `${participants.length} 个 AI，同场竞速`;\n"
                 "  document.title = `${meta.track.name} · 完整回放`;\n"
                 "  $('race-title').textContent = '完整回放';")
    replace_once(script,
                 "  const ksvSourceText = ksvInputs === 1 ? '本回放直接读取 1 份 KSV'",
                 "  const ksvSourceText = ksvInputs === 1 ? '本回放同步原录像的车身姿态、AI 按键与实测集气'")
    replace_once(script, '  if (drift) {\n    const duration = seconds - drift.start;', '''  const gauge = replay.gauge?.slots[watched];
  if (gauge) {
    const sample = seconds >= totalSeconds ? gauge.length - 1 : Math.floor(seconds * 1000 / replay.gauge.sampleMs) - 1;
    const [ratio, bottles] = gauge[sample] ?? [0, 0];
    const percentage = Math.round(ratio * 100);
    mechanicElements.driftFill.style.width = `${percentage}%`;
    mechanicElements.driftValue.textContent = `${percentage}% · ${bottles} 瓶`;
  } else if (drift) {
    const duration = seconds - drift.start;''')
    replace_once(script, "    frameMetrics?.mark('render');",
                 "    if (profiling) $('viewport').dataset.skidMarks = extras?.snapshot().skidMarks ?? 0;\n"
                 "    frameMetrics?.mark('render');")
    replace_once(script, "    updateUi(); frameMetrics?.mark('uiAudio');",
                 "    updateUi(!playing); frameMetrics?.mark('uiAudio');")
    replace_once(script, 'let soundWanted = embedded;', 'let soundWanted = false;')
    client = WEBCLONE / 'KartSim-src/client'
    bundle = target / 'viewer.js'
    subprocess.run(['node', str(viewer / 'build.mjs'), str(client), str(bundle)], check=True)
    spec = importlib.util.spec_from_file_location('race_viewer', viewer / 'serve.py')
    server = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(server)
    build_lock = Lock()

    @lru_cache(maxsize=4)
    def replay_handler(race):
        stage, round_id, _, record, actions, trace, proof = race
        output = target / f'{stage}-{round_id}'
        output.mkdir(exist_ok=True)
        base = output / 'ksv-race.json'
        subprocess.run(['node', str(client / 'ksv-merge.mjs'), '--input', str(record),
                        '--ksv', str(output / 'converted.ksv'), '--race', str(base),
                        '--summary', str(output / 'summary.json'), '--laps', '2',
                        '--track-name', '城镇高速公路', '--kart-name', '疾影 迅'], check=True)
        replay = output / 'replay.json'
        subprocess.run(['node', str(HERE / 'recording.mjs'), str(WEBCLONE), str(base),
                        str(actions), str(trace), str(proof), str(replay)], check=True)
        return server.make_handler(WEBCLONE.parent, bundle, replay)

    first = next((race for race in races if race[0] == 'step2' and race[1] == DEFAULT_REPLAY), None)
    default = replay_handler(first or min(races, key=lambda race: race[2]))

    class Handler(default):
        def get(self, head):
            url = urlsplit(self.path)
            if url.path == '/api/training-status':
                payload = json.dumps(training_status()).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                if not head:
                    self.wfile.write(payload)
                return
            replay_id = parse_qs(url.query).get('id', [None])[0]
            if url.path == '/api/race' and replay_id is not None:
                race = next((race for race in available_replays(recorded_races())
                             if f'{race[0]}-{race[1]}' == replay_id), None)
                if race is None:
                    self.send_error(404)
                    return
                try:
                    with build_lock:
                        handler = replay_handler(race)
                except (subprocess.CalledProcessError, ValueError):
                    self.send_error(422, 'Replay recordings do not match')
                    return
                handler.get(self, head)
                return
            super().get(head)

    return Handler


def main():
    with TemporaryDirectory(prefix='kartsim-full-replay-') as directory:
        handler = build_player(Path(directory))
        with ThreadingHTTPServer(('0.0.0.0', 8792), handler) as server:
            print('KartSim 完整回放已就绪，端口 8792', flush=True)
            server.serve_forever()


if __name__ == '__main__':
    main()
