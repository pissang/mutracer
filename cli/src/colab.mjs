import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';

async function source(runner) {
  return runner+'\n'+await readFile(new URL('../src/colab.py',import.meta.url),'utf8');
}

export async function notebook(archive,job,output,values,runner,suffix) {
  const codeBody = await source(runner);
  // Bound editor line length for notebooks carrying meshes or textures.
  const data = (await readFile(archive)).toString('base64').match(/.{1,4096}/g);
  const text = '## MuTracer · '+job.gpu+'\nUse a fresh '+job.gpu+' runtime and run the cell. '+
    'Blank fields keep the original settings. Use WIDTHxHEIGHT for size and seconds for t. '+
    'This notebook contains executable code and your selected files. Only run trusted copies. '+
    'GPU time consumes Colab quota. The cell requests runtime deletion on exit, including after errors.';
  const fields = job.command === 'still' ? ['size','spp','t'] : ['size','preset'];
  const form = fields.map(key => key+' = '+JSON.stringify(values[key] ?? '')+' # @param {type:"string"}');
  const overrides = fields.map(key => '"'+key+'": '+key).join(', ');
  const code = '# @title Render and download '+suffix.toUpperCase()+'\n'+
    form.join('\n')+'\n'+codeBody+'\nrun_notebook(\n'+data.map(line => '"'+line+'"\n').join('')+
    ', {'+overrides+'})\n';
  const metadata = {accelerator:'GPU',colab:{gpuType:job.gpu},kernelspec:{name:'python3',display_name:'Python 3'}};
  const cells = [{cell_type:'markdown',metadata:{},source:[text]},
    {cell_type:'code',metadata:{cellView:'form'},outputs:[],execution_count:null,source:code.match(/.*\n/g)}];
  await writeFile(output,JSON.stringify({nbformat:4,nbformat_minor:4,metadata,cells}),{flag:'wx'});
}

export async function runColab({dir,archive,job,run,runner,collect,signal}) {
  const session = 'mutracer-'+randomUUID();
  console.error('Colab session '+session+' ('+job.gpu+'). If interrupted, check colab sessions.');
  const call = (op,...args) => run('colab',[op,'-s',session,...args],{signal});
  const script = join(dir,'run.py');
  await writeFile(script,(await source(runner))+'\nrun_uploaded()\n');
  let allocated = false;
  try {
    await call('new','--gpu',job.gpu);
    allocated = true;
    await call('upload',archive,basename(archive));
    await call('exec','--timeout','0','-f',script);
    await collect((name,path) => call('download',name,path));
  } finally {
    try {
      if (allocated || signal.aborted) await run('colab',['stop','-s',session]);
    } catch (error) {
      console.error('Check Colab sessions and run colab stop -s '+session);
      throw error;
    }
  }
}
