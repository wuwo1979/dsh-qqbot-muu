"""Stage a local DSH CLI and QQ plugin core for an account-free Android probe."""
from pathlib import Path
import os, tarfile

repo=Path(__file__).resolve().parents[1]
dsh=Path(os.environ['APPDATA'])/'npm/node_modules/@deepseek-ai/dsh'
if not (dsh/'lib/bin.js').is_file():
    raise SystemExit('local DSH CLI missing')
out=repo/'secrets/x21a-deploy/dsh-probe.tar.gz'
out.parent.mkdir(parents=True,exist_ok=True)
def shell_user(entry):
    entry.uid=entry.gid=2000
    entry.uname=entry.gname=''
    return entry

with tarfile.open(out,'w:gz',compresslevel=2) as tar:
    def add(file,target):
        if file.is_file() and not file.is_symlink():
            tar.add(file,arcname=target,recursive=False,filter=shell_user)
    def modules(base, target):
        for folder,dirs,files in os.walk(base):
            dirs[:]=[d for d in dirs if not d.startswith('.') and d not in ('test','tests','example','examples','prebuilds','fixtures') and not (Path(folder)/d).is_symlink()]
            for name in files:
                f=Path(folder)/name
                if (not name.startswith('.') or name=='.manifest.json') and (f.suffix in ('.js','.json','.mjs','.cjs','.wasm','.html','.css','.woff2','.svg','.png','.ico','.yaml','.yml') or name=='LICENSE'):
                    add(f,target+'/'+f.relative_to(base).as_posix())
    modules(dsh,'dsh')
    modules(repo/'node_modules','qq/node_modules')
    for file in (repo/'dist').rglob('*.js'):
        add(file,'qq/'+file.relative_to(repo).as_posix())
    for file in ['scripts/dsh-instance-guard.mjs','dshqqbot/.qqbot-extensions/lib/group-tiers.mjs','dshqqbot/.qqbot-extensions/lib/atomic-write.mjs','package.json','client/qqbot-settings.js','settings-host.js','entry.js','LICENSE']:
        add(repo/file,'qq/'+file)
    # Never copy the user's patch or profile.
    patch=out.with_name('empty-patch.yml')
    patch.write_text('[]\n',encoding='ascii')
    add(patch,'qq/cordis.patch.yml')
print(out.stat().st_size)
