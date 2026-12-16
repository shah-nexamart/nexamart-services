import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// Read the module pins from this services checkout, wherever it was cloned.
const root=fileURLToPath(new URL('../',import.meta.url));
const modules=JSON.parse(readFileSync(new URL('./modules.json',import.meta.url),'utf8'));
for(const [name,revision] of Object.entries(modules)){
  const directory=name==='ai'?'ai-engine':name;
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
  if(!existsSync(root+directory)){
    git('clone','https://github.com/shah-nexamart/nexamart-'+name+'.git',directory);
    git('-C',directory,'checkout','--detach',revision);
  }else if (!existsSync(root+directory+'/.git') || git('-C',directory,'rev-parse','HEAD')!==revision){
    console.warn(directory+' already exists. Expected revision '+revision+'. Kept local files.');
  }
}
