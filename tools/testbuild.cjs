const p=require('path');
const esbuild=require(p.join(__dirname,'esbuild-pkg','lib','main.js'));
(async()=>{
  const r=await esbuild.transform("const x=1; export default x;",{loader:'js'});
  console.log("ESBUILD OK ->", r.code.trim().replace(/\n/g,' '));
  const b=await esbuild.build({stdin:{contents:"import * as T from 'three'; console.log(T.REVISION);",resolveDir:process.cwd(),loader:'js'},bundle:true,write:false,format:'esm',alias:{three:p.join(__dirname,'..','vendor','three','three.module.js')}});
  console.log("BUNDLE OK bytes:", b.outputFiles[0].contents.length);
})().catch(e=>{console.error("FAIL",e&&e.message)});
