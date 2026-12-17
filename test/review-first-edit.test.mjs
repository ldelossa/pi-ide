import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {setup,plugin,connectIde} from './helpers/environment.mjs';
import {reviewHistory} from './helpers/review-history.mjs';
import {reviewRange} from '../review-range.ts';
import {decode} from './helpers/contracts.mjs';
const options={skip:!plugin,timeout:25000};
async function fixture(t,append){
 const e=await setup(t,plugin,undefined,{editorOnly:true});const {git}=await reviewHistory(e.workspace);
 await git('switch','topic');const path=join(e.workspace,'tail.js');await writeFile(path,append?'one\ntwo\n':'one\ntwo\nremove\n');
 await git('add','tail.js');await git('commit','-qm','Prepare boundary');const base=await git('rev-parse','HEAD');
 await writeFile(path,append?'one\ntwo\nadded\n':'one\ntwo\n');await git('add','tail.js');await git('commit','-qm',append?'Append at EOF':'Delete at EOF');
 const range=await reviewRange(e.workspace,base,'HEAD');await git('switch','main');await e.runLua('vim.o.lines=80;vim.o.columns=200');
 const ide=await connectIde(t,e.lockDir);const call=async(action,revision,args)=>decode('codeReview',await ide.callTool('codeReview',{action,id:'boundary',revision,...args},5000));
 await call('start',undefined,{range});await call('jump',0,{index:1});
 await e.runLua("right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win());cursor=vim.api.nvim_win_get_cursor(right)");
 return {...e,call};
}
test('EOF deletions put the hint after real context and immediately before removed virtual code',options,async t=>{
 const e=await fixture(t,false);assert.equal((await e.call('note',1,{note:'Remove the obsolete tail.'})).shown,true);
 for(const layout of ['inline','split','stacked']){
  await e.runLua(`vim.cmd('PiReview layout ${layout}');vim.cmd('redraw')`);
  const state=JSON.parse(await e.remote(`(function()
   local a=vim.api;local note=require('pi-ide.review_note');local win,parent
   for _,w in ipairs(a.nvim_tabpage_list_wins(0))do if note.is_window(w)then win=w elseif w~=right and vim.wo[w].diff then parent=w end end
   assert(win);local top=a.nvim_win_get_position(win)[1]+1;local row=top+note.height();local below=''
   for col=1,vim.o.columns do below=below..vim.fn.screenstring(row,col)end
   return vim.json.encode({top=top,height=note.height(),context=vim.fn.screenpos(right,2,1).row,below=below,
    cursor=a.nvim_win_get_cursor(right),parent=parent and vim.fn.screenpos(parent,3,1).row-a.nvim_win_get_position(parent)[1] or nil,
    relative=row-a.nvim_win_get_position(right)[1]})
  end)()`));
  assert.equal(state.top,state.context+1,`${layout}: unchanged context must precede the hint`);
  assert.deepEqual(state.cursor,[2,0]);
  if(layout==='inline')assert.match(state.below,/-remove/);else assert.equal(state.parent,state.relative);
 }
 await e.call('end',1);
});
test('EOF additions keep context aligned and place the hint directly before the added line',options,async t=>{
 const e=await fixture(t,true);assert.equal((await e.call('note',1,{note:'Add the new tail step.'})).shown,true);
 for(const layout of ['inline','split','stacked']){
  await e.runLua(`vim.cmd('PiReview layout ${layout}');vim.cmd('redraw')`);
  const state=JSON.parse(await e.remote(`(function()
   local a=vim.api;local note=require('pi-ide.review_note');local win,parent
   for _,w in ipairs(a.nvim_tabpage_list_wins(0))do if note.is_window(w)then win=w elseif w~=right and vim.wo[w].diff then parent=w end end
   assert(win);return vim.json.encode({top=a.nvim_win_get_position(win)[1]+1,height=note.height(),edit=vim.fn.screenpos(right,3,1).row,
    before=vim.fn.screenpos(right,2,1).row-a.nvim_win_get_position(right)[1],parent=parent and vim.fn.screenpos(parent,2,1).row-a.nvim_win_get_position(parent)[1] or nil,cursor=a.nvim_win_get_cursor(right)})
  end)()`));
  assert.equal(state.edit,state.top+state.height);assert.deepEqual(state.cursor,[3,0]);
  if(layout!=='inline')assert.equal(state.before,state.parent);
 }
 await e.call('end',1);
});
