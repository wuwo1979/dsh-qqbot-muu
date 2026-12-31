// Refresh only the dependency-free rule snapshot for standalone WeChat releases.
// 固定 LF 写出：无论 core.autocrlf / 检出换行如何，扩展源与微信包快照都保持字节一致。
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
const source=new URL('../dshqqbot/.qqbot-extensions/lib/relationship-review.mjs',import.meta.url);
const dest=new URL('../dsh-wechat-muu/relationship-review.mjs',import.meta.url);
if(!existsSync(new URL('./package.json',dest))) throw Error('WeChat package is absent');
const text=readFileSync(source,'utf8').replace(/\r\n/g,'\n');
writeFileSync(dest,text,'utf8');
