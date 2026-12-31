# Windows: bound the isolated Node process before its first instruction.
import win32api, win32job as j, win32process as p, win32event, shutil, subprocess, sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
import uuid
job=j.CreateJobObject(None,'qqbot-test-'+str(uuid.uuid4()))
info=j.QueryInformationJobObject(job,j.JobObjectExtendedLimitInformation)
info['BasicLimitInformation']['LimitFlags'] |= j.JOB_OBJECT_LIMIT_JOB_MEMORY | j.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
info['JobMemoryLimit']=2**31
j.SetInformationJobObject(job,j.JobObjectExtendedLimitInformation,info)
args=[shutil.which('node'),str(root/'scripts/selftest-p0-stress.mjs'),*sys.argv[1:]]
proc,thread,_,_=p.CreateProcess(None,subprocess.list2cmdline(args),None,None,True,4,None,str(root),p.STARTUPINFO())
j.AssignProcessToJobObject(job,proc)
mask,_=p.GetProcessAffinityMask(proc)
cpus=[1<<i for i in range(mask.bit_length()) if mask & (1<<i)]
assert len(cpus)>=2
p.SetProcessAffinityMask(proc,sum(cpus[:2]))
assert p.GetProcessAffinityMask(proc)[0]==sum(cpus[:2])
assert j.QueryInformationJobObject(job,j.JobObjectExtendedLimitInformation)['JobMemoryLimit']==2**31
print('Job 2GiB, affinity 2 logical CPUs',flush=True)
p.ResumeThread(thread)
if win32event.WaitForSingleObject(proc,90000): raise TimeoutError()
sys.exit(p.GetExitCodeProcess(proc))
