import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options={skip:!plugin,timeout:25000};
async function fixture(t){
 const env=await setup(t,plugin,undefined,{editorOnly:true});const {git}=await reviewHistory(env.workspace);
 await env.runLua('vim.o.lines=90;vim.o.columns=220');const ide=await connectIde(t,env.lockDir);
 const call=async(action,revision,args)=>decode('codeReview',await ide.callTool('codeReview',{id:'above',action,revision,...args},5000));
 return {...env,git,call};
}

test("review hints directly precede the first edited line while context stays above",options,async t=>{
 const env=await fixture(t),range=await reviewRange(env.workspace,'main','topic');
 await env.call('start',undefined,{range});const pos=await env.call('jump',0,{index:4});
 await env.runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());src=vim.api.nvim_win_get_buf(right)
  original=table.concat(vim.api.nvim_buf_get_lines(src,0,-1,false),'\\n');vim.api.nvim_win_set_cursor(right,{16,2})`);
 assert.equal((await env.call('note',1,{note:'This hunk cancels work that the next search supersedes.'})).shown,true);
 for(const name of ['inline','stacked','split']){
  await env.runLua(`vim.cmd('PiReview layout ${name}');vim.cmd('redraw')`);
  const state=JSON.parse(await env.remote(`(function()
   local api=vim.api;local note=require('pi-ide.review_note');local win,parent
   for _,w in ipairs(api.nvim_tabpage_list_wins(0)) do if note.is_window(w) then win=w elseif w~=right and vim.wo[w].diff then parent=w end end
   assert(win,'Missing hint');local top=api.nvim_win_get_position(win)[1]+1;local first=vim.fn.screenpos(right,13,1).row
   return vim.json.encode({top=top,height=note.height(),first=first,changed=vim.fn.screenpos(right,16,1).row,next=vim.fn.screenpos(right,17,1).row,
    cursor=api.nvim_win_get_cursor(right),same=table.concat(api.nvim_buf_get_lines(src,0,-1,false),'\\n')==original,
    left=parent and vim.fn.screenpos(parent,15,1).row-api.nvim_win_get_position(parent)[1] or nil,
    relative=vim.fn.screenpos(right,18,1).row-api.nvim_win_get_position(right)[1]})
  end)()`));
  assert.equal(state.changed,state.top+state.height,`${name}: first edited line follows the hint directly`);
  assert.equal(state.top,state.first+3,`${name}: preceding context stays above the hint`);
  assert.equal(state.next,state.changed+1,`${name}: no hint splits the first two changed lines`);
  assert.deepEqual(state.cursor,[16,2]);assert.equal(state.same,true);
  if(name!=='inline')assert.equal(state.left,state.relative,`${name}: parent context stays aligned`);
  assert.deepEqual(await env.call('status'),pos);
 }
 await env.call('end',1);
 assert.equal(await env.remote("#vim.api.nvim_buf_get_extmarks(src,vim.api.nvim_get_namespaces()['pi-ide-review-peek'],0,-1,{})"),'0');
});

test("a line-one hint remains above removed virtual code after hide/reopen",options,async t=>{
 const env=await fixture(t);await env.git('switch','topic');const path=join(env.workspace,'search.js');
 await writeFile(path,(await readFile(path,'utf8')).split('\n').slice(1).join('\n'));
 await env.git('add','search.js');await env.git('commit','-qm','Remove obsolete import');
 const range=await reviewRange(env.workspace,'main','HEAD');await env.git('switch','main');
 await env.call('start',undefined,{range});await env.call('jump',0,{index:range.commits.flatMap(c=>c.hunks).length});
 await env.runLua("right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())");
 assert.equal((await env.call('note',1,{note:'Remove the import no longer used by this module.'})).shown,true);
 for(let i=0;i<2;i++){
  const state=JSON.parse(await env.remote(`(function()
   vim.cmd('redraw');local note=require('pi-ide.review_note');local win
   for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if note.is_window(w) then win=w end end
   local row=vim.api.nvim_win_get_position(win)[1]+1+note.height();local text=''
   for col=1,vim.o.columns do text=text..vim.fn.screenstring(row,col) end
   return vim.json.encode({below=text,source=vim.fn.screenpos(right,1,1).row,row=row,cursor=vim.api.nvim_win_get_cursor(right)})
  end)()`));
  assert.match(state.below,/-import \{ fetchHits \}/,'Deleted code belongs below the annotation, not above or inside it');
  assert.equal(state.source,state.row+1);assert.deepEqual(state.cursor,[1,0]);
  if(i===0)await env.runLua("vim.cmd('PiReview note');assert(not require('pi-ide.review_note').is_open());vim.cmd('PiReview note')");
 }
 await env.call('end',1);
});

test("first-line insertion/addition/deletion hints fit before code while keeping source cursors",options,async t=>{
 const env=await fixture(t),range=await reviewRange(env.workspace,'main','topic');await env.call('start',undefined,{range});let revision=0;
 for(const index of [1,7,6]){
  const pos=await env.call('jump',revision,{index});revision=pos.revision;
  await env.runLua("vim.cmd('PiReview layout inline');right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());cursor=vim.api.nvim_win_get_cursor(right)");
  assert.equal((await env.call('note',revision,{note:'This hunk contributes to the selected commit algorithm.'})).shown,true);
  for(const name of ['inline','stacked','split']){
   await env.runLua(`vim.cmd('PiReview layout ${name}');assert(require('pi-ide.review_note').is_open(),'Missing first-line note in ${name}');assert(vim.deep_equal(vim.api.nvim_win_get_cursor(right),cursor))`);
  }
 }
 await env.call('end',revision);
});

test("small stacked layouts reveal context on explicit navigation when space becomes available",options,async t=>{
 const env=await fixture(t);await env.runLua('vim.o.lines=26;vim.o.columns=80');const range=await reviewRange(env.workspace,'main','topic');
 await env.call('start',undefined,{range});await env.call('jump',0,{index:4});
 await env.call('note',1,{note:'Cancels the old fetch and gives the new search its own signal.'});
 await env.runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());vim.api.nvim_win_set_cursor(right,{16,2})
  vim.cmd('PiReview layout stacked');vim.cmd('PiReview nav');assert(require('pi-ide.review_note').is_open(),'Cached hint should fit after hiding the short drawer')
  assert(vim.deep_equal(vim.api.nvim_win_get_cursor(right),{16,2}));vim.cmd('redraw')
  local parent;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0))do if w~=right and vim.wo[w].diff then parent=w end end
  assert(vim.fn.screenpos(right,13,1).row-vim.api.nvim_win_get_position(right)[1]==vim.fn.screenpos(parent,12,1).row-vim.api.nvim_win_get_position(parent)[1],'Small stacked reveal must retain parent alignment')`);
 await env.call('end',1);
});

test("source exploration hides an offscreen annotation without pulling the viewport back",options,async t=>{
 const env=await fixture(t),range=await reviewRange(env.workspace,'main','topic');await env.call('start',undefined,{range});await env.call('jump',0,{index:4});
 await env.call('note',1,{note:'This hunk cancels superseded work.'});
 await env.runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());note=require('pi-ide.review_note')
  vim.api.nvim_set_current_win(right);vim.api.nvim_win_set_cursor(right,{20,1});local v=vim.fn.winsaveview();v.topline=17;v.topfill=0;vim.fn.winrestview(v);vim.cmd('redraw');note.reflow()`);
 assert.equal(await env.remote('note.offscreen() and note.height()>0'),'true','exploring away hides the pane and keeps its rows');
 assert.equal(await env.remote('vim.api.nvim_win_get_cursor(right)[1]'),'20');
 assert.equal(await env.remote('vim.fn.getwininfo(right)[1].topline'),'17');
 assert.equal((await env.call('note',1,{note:'This cached hint must not pull an explored viewport back.'})).shown,false);
 assert.equal(await env.remote('vim.fn.getwininfo(right)[1].topline'),'17');
 await env.runLua(`vim.cmd('PiReview note');assert(note.is_open());assert(vim.fn.getwininfo(right)[1].topline<=16)
  note.focus();hint=vim.api.nvim_get_current_buf();for _=1,8 do assert(note.reflow()) end`);
 assert.equal(await env.remote('vim.api.nvim_get_current_buf()==hint'),'true');
 assert.equal(await env.remote('vim.api.nvim_win_get_cursor(right)[1]'),'20');
 await env.call('end',1);
});
