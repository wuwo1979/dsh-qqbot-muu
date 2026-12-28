"""Open Douyin with scoped CDN routing. Optional loopback bridge for the dedicated profile only."""
import argparse
import concurrent.futures as futures
import ipaddress
import json
import os
from pathlib import Path

import subprocess
import sys
from urllib.parse import urlsplit

DOC = 'https://open.douyin.com/platform/resource/docs/openapi/video-management/douyin/create/create-video'
CREATOR = 'https://creator.douyin.com/creator-micro/content/manage'
UPLOAD = 'https://creator.douyin.com/creator-micro/content/upload'
CHECKS = {DOC:b'video.create', CREATOR:'抖音创作者中心'.encode()}
RESOLVERS = ('https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query','https://dns.alidns.com/resolve')

def fetch(url, ip=None):
    args = ['curl.exe' if os.name=='nt' else 'curl','-q','-fsS','--max-time','7','--connect-timeout','4','--max-filesize','5000000','-H','Accept: application/dns-json' if not ip and '?name=' in url else 'Accept: */*']
    if ip:
        args += ['--resolve',f'{urlsplit(url).hostname}:443:{ip}']
    try:
        return subprocess.run(args+[url],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=9).stdout
    except (OSError,subprocess.SubprocessError):
        return b''

def lookup(host, resolver, family='A'):
    try:
        data=json.loads(fetch(f'{resolver}?name={host}&type={family}'))
        if data.get('Status')!=0: return []
        ips=[ipaddress.ip_address(row['data']) for row in data['Answer'] if row.get('type')==(28 if family=='AAAA' else 1)]
        return [str(ip) for ip in ips if ip.is_global and not ip.is_multicast][:4]
    except (ValueError,KeyError,TypeError,AttributeError):
        return []

def route(url):
    host=urlsplit(url).hostname
    expected=CHECKS[url]
    if expected in fetch(url):
        print(host,'系统解析可用',flush=True)
        return host,None
    with futures.ThreadPoolExecutor(3) as dns:
        ips=list(dict.fromkeys(ip for group in dns.map(lambda provider:lookup(host,provider),RESOLVERS) for ip in group))
    with futures.ThreadPoolExecutor(4) as net:
        for start in range(0,len(ips),4):
            pending={net.submit(fetch,url,ip):ip for ip in ips[start:start+4]}
            for job in futures.as_completed(pending):
                if expected in job.result():
                    print(host,'已验证替代节点',pending[job],flush=True)
                    return host,pending[job]
    raise RuntimeError(host+' 暂无可验证的 HTTPS 节点，请检查网络后重试')

def browser():
    for root in ('ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA'):
        if not os.environ.get(root):continue
        for exe in ('Google/Chrome/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe'):
            path=Path(os.environ[root])/exe
            if path.is_file():return str(path)
    raise RuntimeError('找不到 Chrome 或 Edge')

STATIC_HOSTS=('lf-c-flwb.bytetos.com','lf-fe-creator.douyinstatic.com','lf3-short.ibytedapm.com',
              'lf-zt.douyin.com','lf-cdn-tos.bytescm.com','live.douyin.com','www.douyin.com','tos-hlcu-040051210.douyin.com')

def asset_route(host):
    if host.startswith('tos-'):
        # Media delivery is independent of the creator frontend. Validate TLS before binding.
        for provider in (RESOLVERS[2],RESOLVERS[0]):
            for ip in lookup(host,provider,'AAAA')[:2]:
                try:
                    result=subprocess.run(['curl.exe','-q','--silent','--max-time','4','--resolve',
                        f'{host}:443:[{ip}]','-o','NUL','-w','%{http_code}',f'https://{host}/'],
                        capture_output=True,timeout=6)
                    if result.returncode==0 and result.stdout in (b'200',b'204',b'403',b'404'):
                        print('视频存储节点 HTTPS 已验证',host,flush=True)
                        return host,'['+ip+']'
                except (OSError,subprocess.SubprocessError):
                    pass
        return host,None
    for provider in RESOLVERS[:2]:
        ips=lookup(host,provider)
        if ips:return host,ips[0]
    return host,None

def options(routes):
    routes=list(routes)
    if dict(routes).get('creator.douyin.com'):
        with futures.ThreadPoolExecutor(6) as net:
            routes.extend(net.map(asset_route,STATIC_HOSTS))
    maps=[f'MAP {host} {ip}' for host,ip in routes if ip]
    return ['--no-first-run','--no-default-browser-check']+(['--host-resolver-rules='+','.join(maps)] if maps else [])

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--check',action='store_true')
    parser.add_argument('--upload',action='store_true')
    parser.add_argument('--publish-center',action='store_true',help='Enable a temporary local integration port on the dedicated profile')
    args=parser.parse_args()
    with futures.ThreadPoolExecutor(max_workers=2) as pool:
        results=[pool.submit(route,url) for url in ([CREATOR] if args.publish_center else CHECKS)]
        routes=[]
        for f in results:
            try:routes.append(f.result())
            except RuntimeError as error:print(error,file=sys.stderr)
    if args.check:return int(len(routes)!=len(CHECKS))
    if not routes:return 1
    profile=Path(os.environ['LOCALAPPDATA'])/'QQBot'/'DouyinCreator'
    tabs=[(UPLOAD if args.upload and url==CREATOR else url) for url in (CREATOR,DOC) if urlsplit(url).hostname in dict(routes)]
    print('请先关闭上一次打开的投稿专窗，以便新解析生效。专窗与日常浏览器分开保存登录。')
    bridge=['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'] if args.publish_center else []
    subprocess.Popen([browser(),'--user-data-dir='+str(profile),'--new-window',*bridge,*options(routes),*tabs],
                     stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL)
    return 0

if __name__=='__main__':
    sys.exit(main())
