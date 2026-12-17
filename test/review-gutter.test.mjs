import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde,plugin,setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";
const options={skip:!plugin,timeout:25000};
async function fixture(t,columns=220){
 const env=await setup(t,plugin,undefined,{editorOnly:true});await reviewHistory(env.workspace);
 await env.runLua(`vim.o.lines=90;vim.o.columns=${columns};vim.wo.number=true;vim.wo.relativenumber=true;vim.wo.numberwidth=5;vim.wo.foldcolumn='2';vim.wo.statuscolumn=''`);
 const range=await reviewRange(env.workspace,'main','topic');const ide=await connectIde(t,env.lockDir);
 const call=async(action,revision,args)=>decode('codeReview',await ide.callTool('codeReview',{id:'gutter',action,revision,...args},5000));
 await call('start',undefined,{range});await call('jump',0,{index:4});
 await env.runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());src=vim.api.nvim_win_get_buf(right)
  original=table.concat(vim.api.nvim_buf_get_lines(src,0,-1,false),'\\n');vim.api.nvim_win_set_cursor(right,{16,2})
  function hintwin() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0))do if require('pi-ide.review_note').is_window(w)then return w end end end
  function inset_aligned()
   local w=hintwin();if not w then return false end;local i=vim.fn.getwininfo(right)[1];local c=vim.api.nvim_win_get_config(w)
   return c.col==i.textoff and c.width==i.width-i.textoff
  end`);
 assert.equal((await call('note',1,{note:'This hint explains how the selected lines contribute to the algorithm.'})).shown,true);
 return {...env,call};
}

test('review hint chrome begins at the real text column and leaves native gutter rows blank',options,async t=>{
 const env=await fixture(t);
 for(const layout of ['inline','stacked','split']){
  await env.runLua(`vim.cmd('PiReview layout ${layout}');assert(inset_aligned());vim.cmd('redraw')`);
  const state=JSON.parse(await env.remote(`(function()
   local a=vim.api;local w=hintwin();local i=vim.fn.getwininfo(right)[1];local c=a.nvim_win_get_config(w);local p=a.nvim_win_get_position(w)
   local gutter={};for row=p[1]+1,p[1]+require('pi-ide.review_note').height()do local s='';for col=i.wincol,i.wincol+i.textoff-1 do s=s..vim.fn.screenstring(row,col)end;gutter[#gutter+1]=s end
   local first=vim.fn.screenpos(right,16,1)
   return vim.json.encode({left=p[2]+1,textcol=first.col,width=c.width,expected=i.width-i.textoff,offset=i.textoff,gutter=gutter,
    top=p[1]+1,first=first.row,height=require('pi-ide.review_note').height(),cursor=a.nvim_win_get_cursor(right),same=table.concat(a.nvim_buf_get_lines(src,0,-1,false),'\\n')==original})
  end)()`));
  assert.ok(state.offset>0);assert.equal(state.left,state.textcol);assert.equal(state.width,state.expected);
  assert.ok(state.gutter.every(s=>/^\s*$/.test(s)),`${layout}: gutter remains outside the note`);
  assert.equal(state.first,state.top+state.height);assert.deepEqual(state.cursor,[16,2]);assert.equal(state.same,true);
 }
 await env.call('end',1);
});

test('number/sign/fold/status-column changes update the cached inset without changing source state',options,async t=>{
 const env=await fixture(t);
 await env.runLua(`vim.api.nvim_set_current_win(right);global_statuscolumn=vim.go.statuscolumn
  vim.wo.numberwidth=6;vim.wo.signcolumn='yes:2';vim.wo.foldcolumn='3'`);
 assert.equal(await env.remote('vim.wait(1500,inset_aligned)'),'true');
 await env.runLua(`vim.wo.statuscolumn='[%l] ';vim.wo.relativenumber=false`);
 assert.equal(await env.remote('vim.wait(1500,inset_aligned)'),'true');
 await env.runLua(`vim.wo.statuscolumn='';vim.wo.number=false;vim.wo.relativenumber=false;vim.wo.signcolumn='no';vim.wo.foldcolumn='0'`);
 assert.equal(await env.remote('vim.wait(1500,inset_aligned)'),'true');
 assert.equal(await env.remote('vim.api.nvim_win_get_config(hintwin()).col'),'0');
 assert.equal(await env.remote('vim.go.statuscolumn==global_statuscolumn'),'true');
 assert.equal(await env.remote("table.concat(vim.api.nvim_buf_get_lines(src,0,-1,false),'\\n')==original"),'true');
 assert.equal((await env.call('status')).revision,1);
 await env.call('end',1);
});

test('narrow paired text areas remain usable after accounting for the source gutter',options,async t=>{
 const env=await fixture(t,80);await env.runLua("vim.cmd('PiReview layout split');assert(inset_aligned())");
 assert.equal(await env.remote(`(function()vim.cmd('redraw');local p;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0))do if w~=right and vim.wo[w].diff then p=w end end;return vim.fn.screenpos(right,18,1).row-vim.api.nvim_win_get_position(right)[1]==vim.fn.screenpos(p,15,1).row-vim.api.nvim_win_get_position(p)[1]end)()`),'true','Narrow reveal preserves paired context alignment');
 const width=Number(await env.remote('vim.api.nvim_win_get_config(hintwin()).width'));
 assert.ok(width>=24&&width<34,`Expected a usable narrow text area, got ${width}`);
 await env.call('end',1);
});
