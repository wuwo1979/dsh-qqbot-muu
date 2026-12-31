"""Build a self-contained ADB staging tree from checksum-verified Termux packages."""
from pathlib import Path
import concurrent.futures, gzip, hashlib, io, re, subprocess, tarfile
import zstandard

root = Path(__file__).resolve().parents[1] / 'secrets' / 'x21a-deploy'
root.mkdir(parents=True,exist_ok=True)
url = 'https://packages.termux.dev/apt/termux-main/'
def fetch(name, remote):
    path = root / name
    if not path.exists():
        subprocess.run(['curl.exe','-fsSL','--retry','2','--max-time','90','-o',str(path)+'.part',url+remote], check=True)
        Path(str(path)+'.part').replace(path)
    return path.read_bytes()

release=fetch('InRelease','dists/stable/InRelease').decode()
index=fetch('Packages.gz','dists/stable/main/binary-aarch64/Packages.gz')
digest=hashlib.sha256(index).hexdigest()
if not re.search(digest+r'\s+\d+ main/binary-aarch64/Packages.gz',release):
    raise ValueError('Termux index mismatch')
packages={}
for row in gzip.decompress(index).decode().split('\n\n'):
    entry=dict(line.split(': ',1) for line in row.splitlines() if ': ' in line and not line.startswith(' '))
    if 'Package' in entry: packages[entry['Package']]=entry
stage=root/'arm64'
stage.mkdir(exist_ok=True)
def unpack(name):
    record=packages[name]
    file=record['Filename']
    data=fetch(Path(file).name.replace(':','_'),file)
    if hashlib.sha256(data).hexdigest()!=record['SHA256']: raise ValueError(name+' digest mismatch')
    (stage/(name.replace('+','p')+'-links.sh')).write_text('')
    pos=8
    while pos<len(data):
        header=data[pos:pos+60]
        size=int(header[48:58])
        if header.startswith(b'data.tar.'):
            archive=data[pos+60:pos+60+size]
            if header.startswith(b'data.tar.zst'):
                archive=zstandard.ZstdDecompressor().stream_reader(archive).read()
            with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                for member in tar:
                    short=Path(member.name).name
                    if member.issym() and re.fullmatch(r'lib[+\w.-]+\.so(\.\d+)*',short) and '/usr/lib/' in member.name:
                        target=Path(member.linkname).name
                        if re.fullmatch(r'lib[+\w.-]+\.so(\.\d+)*',target):
                            with (stage/(name.replace('+','p')+'-links.sh')).open('a',encoding='ascii',newline='') as script:
                                script.write('ln -sf '+target+' '+short+'\n')
                    if not member.isfile() or not (member.name.endswith(('/bin/node','/bin/openssl')) or
                        (re.fullmatch(r'lib[+\w.-]+\.so(\.\d+)*',short) and '/usr/lib/' in member.name)): continue
                    (stage/short).write_bytes(tar.extractfile(member).read())
            print('verified',name,record['Version'])
            return
        pos+=60+size+size%2
    raise ValueError('missing archive')
with concurrent.futures.ThreadPoolExecutor(5) as pool:
    list(pool.map(unpack,'nodejs-lts libc++ c-ares libicu libsqlite zlib openssl3 openssl openssl-tool'.split()))
