// Refresh only the dependency-free rule snapshot for standalone WeChat releases.
import {copyFileSync,existsSync} from 'node:fs';
const source=new URL('../dshqqbot/.qqbot-extensions/lib/relationship-review.mjs',import.meta.url);
const dest=new URL('../dsh-wechat-muu/relationship-review.mjs',import.meta.url);
if(!existsSync(new URL('./package.json',dest))) throw Error('WeChat package is absent');
copyFileSync(source,dest);
