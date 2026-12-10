#!/usr/bin/env node
// Isolated local capture: one deterministic canvas, one optional final audio mix.
import {createServer} from 'node:http';
import {readFile, stat, mkdir, access, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
const args=process.argv.slice(2), opts={};
for(let i=0;i<args.length;i+=2){if(!args[i]?.startsWith('--')||!args[i+1])throw new Error('Use --project DIR --out FILE [--width 1920 --fps 24 --audio MIX --start 0 --duration SECONDS]');opts[args[i].slice(2)]=args[i+1]}
const supported=new Set(['project','out','width','fps','audio','start','duration']);for(const k of Object.keys(opts))if(!supported.has(k))throw new Error('Unknown option: '+k);
if(!opts.project||!opts.out)throw new Error('--project and --out are required');
const root=path.resolve(opts.project),output=path.resolve(opts.out),width=Number(opts.width||1920),height=width*9/16,start=Number(opts.start||0);
if(!Number.isInteger(width)||width<320||width>7680||!Number.isInteger(height)||width%2||height%2||!Number.isFinite(start)||start<0)throw new Error('Use even 16:9 dimensions (e.g. width 640, 1280, 1920 or 3840) and nonnegative start');
try{await access(output);throw new Error('Output exists; choose a new version: '+output)}catch(e){if(e.code!=='ENOENT')throw e}
const pw=process.env.PLAYWRIGHT_MODULE?await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE)).href):await import('playwright');
const chromium=pw.chromium||pw.default?.chromium;if(!chromium)throw new Error('Playwright Chromium is unavailable');
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.svg':'image/svg+xml','.webp':'image/webp','.wav':'audio/wav','.mp3':'audio/mpeg','.woff2':'font/woff2','.vtt':'text/vtt'};
const server=createServer(async(req,res)=>{try{const file=path.resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://local').pathname));if(file!==root&&!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return}const target=(await stat(file)).isDirectory()?path.join(file,'playback.html'):file;res.setHeader('Content-Type',mime[path.extname(target)]||'application/octet-stream');res.end(await readFile(target))}catch{res.writeHead(404);res.end('Not found')}});
let browser,enc,stderr='',exitPromise;const began=Date.now();
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');const origin=`http://127.0.0.1:${server.address().port}`;
 browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE?{executablePath:process.env.CHROMIUM_EXECUTABLE}:{})});
 const context=await browser.newContext({viewport:{width,height},deviceScaleFactor:1});
 await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin+'/playback.html?export=1&width='+width);await page.evaluate(()=>window.sceneReady);
 const info=await page.evaluate(()=>window.videoInfo),fps=Number(opts.fps||info.fps),duration=Number(opts.duration||info.duration-start);
 if(!Number.isInteger(fps)||fps<1||fps>60||!Number.isFinite(duration)||duration<=0||start+duration>info.duration+.001)throw new Error('Invalid frame rate or selected range');
 let audio=opts.audio?path.resolve(opts.audio):info.audio?path.resolve(root,info.audio):null;
 if(audio){await access(audio);const audioDuration=Number(execFileSync(process.env.FFPROBE||'ffprobe',['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1',audio],{encoding:'utf8'}).trim());if(!opts.duration&&audioDuration>info.duration+.05)throw new Error('Audio outlasts the project. Resolve the ending or extend the timeline before export.');}
 await mkdir(path.dirname(output),{recursive:true});const frames=Math.ceil(duration*fps),ff=['-hide_banner','-loglevel','error','-n','-f','image2pipe','-vcodec','png','-framerate',String(fps),'-i','pipe:0'];
 if(audio)ff.push('-ss',String(start),'-i',audio);ff.push('-map','0:v:0','-c:v','libx264','-preset','medium','-crf','18','-pix_fmt','yuv420p');
 if(audio)ff.push('-map','1:a:0','-af','apad','-c:a','aac','-b:a','320k');else ff.push('-an');
 ff.push('-t',String(frames/fps),'-movflags','+faststart',output);enc=spawn(process.env.FFMPEG||'ffmpeg',ff,{stdio:['pipe','ignore','pipe']});enc.stderr.on('data',b=>stderr+=b.toString());
 let processError;enc.on('error',e=>processError=e);enc.stdin.on('error',e=>processError=e);exitPromise=new Promise(resolve=>enc.once('close',code=>resolve(code)));
 for(let i=0;i<frames;i++){if(processError)throw processError;if(enc.exitCode!==null)throw new Error('Encoder stopped: '+stderr);await page.evaluate(t=>window.renderAt(t),start+i/fps);const frame=await page.locator('#stage').screenshot({type:'png',animations:'disabled'});if(!enc.stdin.write(frame))await once(enc.stdin,'drain');if(errors.length)throw new Error(errors.join('\n'));if(i%fps===0)process.stdout.write(`\rRendering ${i}/${frames}`)}
 enc.stdin.end();const code=await exitPromise;if(code!==0)throw new Error('FFmpeg failed: '+stderr);
 const receipt={output,width,height,fps,frames,duration:frames/fps,start,audio,sample:info.sample,elapsedSeconds:(Date.now()-began)/1000,checks:'Rendered in isolated headless Chromium; listening review not performed.'};await writeFile(output+'.render.json',JSON.stringify(receipt,null,2)+'\n');console.log('\n'+JSON.stringify(receipt));
}catch(e){if(enc&&enc.exitCode===null)enc.kill('SIGTERM');throw e}finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve))}
