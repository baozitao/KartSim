from http.server import ThreadingHTTPServer
import importlib.util
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
WEBCLONE = Path('/opt/kartsim/kart-train/webclone')
RECORDINGS = Path('/recordings')
RECORD = '37802-99.232s.ksv'


def replace_once(path, old, new):
    source = path.read_text(encoding='utf-8')
    if source.count(old) != 1:
        raise ValueError(f'播放器版本不匹配：{path.name}')
    path.write_text(source.replace(old, new), encoding='utf-8')


def build_player(target):
    viewer = target / 'race-viewer'
    shutil.copytree(WEBCLONE / 'race-viewer', viewer)
    shutil.copytree(WEBCLONE / 'race', target / 'race')
    page = viewer / 'index.html'
    replace_once(page,
                 '  <a class="back-link" href="/" style="position:fixed;right:14px;bottom:12px;z-index:99999;padding:8px 12px;background:#163042;color:white;border-radius:8px;text-decoration:none">返回训练面板</a>\n', '')
    replace_once(page, '<span>真实物理比赛回放 · 原版赛车、车手与动作</span>',
                 '<span><a style="color:inherit" href="http://127.0.0.1:8791/">返回训练看板</a></span>')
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
    const sample = Math.floor(seconds * 1000 / replay.gauge.sampleMs) - 1;
    const [ratio, bottles] = gauge[Math.min(gauge.length - 1, sample)] ?? [0, 0];
    const percentage = Math.round(ratio * 100);
    mechanicElements.driftFill.style.width = `${percentage}%`;
    mechanicElements.driftValue.textContent = `${percentage}% · ${bottles} 瓶`;
  } else if (drift) {
    const duration = seconds - drift.start;''')
    replace_once(script, "    frameMetrics?.mark('render');",
                 "    if (profiling) $('viewport').dataset.skidMarks = extras?.snapshot().skidMarks ?? 0;\n"
                 "    frameMetrics?.mark('render');")
    client = WEBCLONE / 'KartSim-src/client'
    base = target / 'ksv-race.json'
    stage = RECORDINGS / 'recovery-runs/step2'
    record = stage / 'records' / RECORD
    subprocess.run(['node', str(client / 'ksv-merge.mjs'), '--input', str(record),
                    '--ksv', str(target / 'converted.ksv'), '--race', str(base),
                    '--summary', str(target / 'summary.json'), '--laps', '2',
                    '--track-name', '城镇高速公路', '--kart-name', '黑骑士 迅'], check=True)
    replay = target / 'replay.json'
    subprocess.run(['node', str(HERE / 'recording.mjs'), str(WEBCLONE), str(base),
                    f'{record}.actions.json', str(RECORDINGS / 'telemetry-step2-37802.json'),
                    str(stage / 'replay-proof-37802.json'), str(replay)], check=True)
    bundle = target / 'viewer.js'
    subprocess.run(['node', str(viewer / 'build.mjs'), str(client), str(bundle)], check=True)
    spec = importlib.util.spec_from_file_location('race_viewer', viewer / 'serve.py')
    server = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(server)
    return server.make_handler(WEBCLONE.parent, bundle, replay)


def main():
    with TemporaryDirectory(prefix='kartsim-full-replay-') as directory:
        handler = build_player(Path(directory))
        with ThreadingHTTPServer(('0.0.0.0', 8792), handler) as server:
            print('KartSim 完整回放已就绪，端口 8792', flush=True)
            server.serve_forever()


if __name__ == '__main__':
    main()
