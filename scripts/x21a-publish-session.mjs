import {createRequire} from 'node:module'
import {getSystemErrorName} from 'node:util'
import {dirname} from 'node:path'

// Android denies hard links. Publish an already fsynced temporary file without replacing an existing log.
export function publishSession(tmp,dest){
  if(process.platform!=='android'||process.arch!=='arm64'||dirname(tmp)!==dirname(dest))throw Error('Expected Android arm64 sibling files')
  const ffi=createRequire(import.meta.url)('koffi')
  const libc=ffi.load('libc.so')
  // AArch64 __NR_renameat2 = 276, AT_FDCWD = -100, RENAME_NOREPLACE = 1.
  const syscall=libc.func('long syscall(long nr, long a, const char *src, long b, const char *dst, long flags)')
  if(syscall(276,-100,tmp,-100,dest,1)!==0){
    const errno=ffi.errno()||5
    throw Object.assign(Error('Cannot publish session'),{code:getSystemErrorName(-errno),errno,syscall:'renameat2'})
  }
}
