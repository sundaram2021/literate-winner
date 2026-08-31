const http=require('http'),fs=require('fs'),p=require('path');
const ROOT=p.join(__dirname,'..');
const MT={'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm'};
http.createServer((q,s)=>{
  let f=decodeURIComponent(q.url.split('?')[0]); if(f==='/')f='/index.html';
  const fp=p.join(ROOT,f);
  if(!fp.startsWith(ROOT)||!fs.existsSync(fp)||fs.statSync(fp).isDirectory()){s.writeHead(404);return s.end('404');}
  s.writeHead(200,{'Content-Type':MT[p.extname(fp)]||'application/octet-stream'});
  fs.createReadStream(fp).pipe(s);
}).listen(process.env.PORT||8080,()=>console.log('serving '+ROOT+' on '+(process.env.PORT||8080)));
