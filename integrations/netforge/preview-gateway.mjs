// Bounded public PRACTICE preview only; no chain or money routes.
// The kit-play server stays on loopback. Public TLS terminates at Render.
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
const port=Number(process.env.PORT||10000), internal=4663;
const hostname=process.env.RENDER_EXTERNAL_HOSTNAME;
if(!hostname||!hostname.endsWith('.onrender.com'))throw Error('Expected a Render preview hostname');
const origin='https://'+hostname;
const child=spawn('npm',['run','play','--','--host','127.0.0.1','--port',String(internal),'--no-open'],{cwd:resolve('pokerpals-netforge'),stdio:'inherit',env:{...process.env}});
child.on('exit',code=>process.exit(code||1));child.on('error',e=>{console.error(e.message);process.exit(1)});
const counts=new Map();let sockets=0;
function allow(req,kind){const host=req.headers.host;if(host!==hostname)return false;const o=req.headers.origin;if(o&&o!==origin)return false;if(kind==='ws'&&o!==origin)return false;const key=String(req.headers['x-forwarded-for']||req.socket.remoteAddress).split(',').at(-1).trim();const now=Date.now();if(counts.size>=1024&&!counts.has(key))return false;let c=counts.get(key);if(!c||now-c.start>=60000){c={start:now,n:0};counts.set(key,c)}return ++c.n<=180}
setInterval(()=>{for(const [k,v] of counts)if(Date.now()-v.start>=60000)counts.delete(k)},60000).unref();
const headers=req=>({...req.headers,host:'127.0.0.1:'+internal,...(req.headers.origin?{origin:'http://127.0.0.1:'+internal}:{})});
const fail=(res,status,msg)=>{res.writeHead(status,{'content-type':'text/plain','cache-control':'no-store'});res.end(msg)};
const server=http.createServer((req,res)=>{
 const path=new URL(req.url,'http://local').pathname;
 if(!allow(req,'http'))return fail(res,403,'Preview origin or rate limit');
 const get=req.method==='GET'||req.method==='HEAD';
 const post=req.method==='POST'&&path==='/world/join';
 if(!((get&&(path==='/'||path==='/health'||path.startsWith('/assets/')||path.startsWith('/profile/')))||post))return fail(res,403,'Practice preview only');
 if(post&&Number(req.headers['content-length']||0)>8192)return fail(res,413,'Request too large');
 let size=0;const up=http.request({hostname:'127.0.0.1',port:internal,method:req.method,path:req.url,headers:headers(req)},r=>{res.writeHead(r.statusCode,{...r.headers,'x-content-type-options':'nosniff','referrer-policy':'no-referrer','x-frame-options':'DENY'});r.pipe(res)});
 up.on('error',()=>{if(!res.headersSent)fail(res,503,'Practice room starting');else res.destroy()});
 req.on('data',c=>{size+=c.length;if(size>8192){up.destroy();req.destroy()}});req.pipe(up);
});
server.on('upgrade',(req,socket,head)=>{
 if(!allow(req,'ws')||sockets>=32||req.headers.upgrade?.toLowerCase()!=='websocket'||!/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\?|$)/.test(req.url)){socket.destroy();return}
 sockets++;let released=false;const release=()=>{if(!released){released=true;sockets--}};socket.on('close',release);socket.on('error',()=>socket.destroy());
 const upstream=net.connect(internal,'127.0.0.1',()=>{let h='GET '+req.url+' HTTP/1.1\r\n';for(const[k,v]of Object.entries(headers(req)))if(v!==undefined)h+=k+': '+v+'\r\n';upstream.write(h+'\r\n');if(head.length)upstream.write(head);socket.pipe(upstream).pipe(socket)});
 upstream.on('error',()=>socket.destroy());upstream.on('close',()=>socket.destroy());socket.on('close',()=>upstream.destroy());
});
server.requestTimeout=15000;server.headersTimeout=10000;
server.listen(port,'0.0.0.0',()=>console.log('Practice preview gateway listening',port));
process.on('SIGTERM',()=>{child.kill('SIGTERM');server.close();});
