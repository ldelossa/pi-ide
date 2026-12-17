import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import {test} from "node:test";
import {plugin,setup,luaVal} from "./helpers/environment.mjs";
const options={skip:!plugin,timeout:20000};
async function fixture(t){
 const env=await setup(t,plugin,undefined,{editorOnly:true});
 const path=join(env.workspace,'source.js');await writeFile(path,Array.from({length:80},(_,i)=>'source '+(i+1)).join('\n')+'\n');
 await env.runLua(`vim.o.lines=60;vim.o.columns=120;vim.cmd.edit(${luaVal(path)});parent=vim.api.nvim_get_current_win();vim.api.nvim_win_set_cursor(parent,{20,0});vim.cmd('normal! zt')
  vim.api.nvim_set_hl(0,'Normal',{fg=0xcdcecf,bg=0x131a24});vim.api.nvim_set_hl(0,'Pmenu',{fg=0xcdcecf,bg=0x2b3b51})
  vim.api.nvim_set_hl(0,'GlancePreviewNormal',{bg=0x1d242f,italic=true})
  vim.api.nvim_set_hl(0,'GlanceWinBarTitle',{fg=0xcdcecf,bg=0x272e39,bold=true})
  vim.api.nvim_set_hl(0,'FloatFooter',{fg=0x86abdc,bold=true})
  original=vim.api.nvim_get_hl(0,{name='GlancePreviewNormal',link=false})
  note=require('pi-ide.review_note');assert(note.show(parent,20,'A cached terse hint.','Hunk 1/2',function()end,function()end,'source.js:20'))
  note.focus();win=vim.api.nvim_get_current_win()`);
 return {...env,path};
}
const luminance=n=>{const c=[(n>>16)&255,(n>>8)&255,n&255].map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4});return c[0]*.2126+c[1]*.7152+c[2]*.0722};
const contrast=(a,b)=>(Math.max(luminance(a),luminance(b))+.05)/(Math.min(luminance(a),luminance(b))+.05);
const roles=`vim.json.encode({body=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintNormal',link=false}),title=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintTitle',link=false}),
 muted=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintMuted',link=false}),key=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintKey',link=false}),
 chrome=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintChrome',link=false}),
 normal=vim.api.nvim_win_call(parent,function()return vim.api.nvim_get_hl(0,{name='Normal',link=false})end)})`;
function cohesive(state,label){
 const bg=state.body.bg;const band=state.chrome.bg;const surface=contrast(bg,state.normal.bg);
 assert.ok(surface>=1.28&&surface<=1.6,label+': tinted surface '+surface);
 assert.ok(contrast(band,bg)>=1.2,label+': header/footer band separates from body '+contrast(band,bg));
 for(const role of ['title','muted','key'])assert.equal(state[role].bg,band,label+': '+role+' shares the header/footer band');
 assert.ok(contrast(state.body.fg,bg)>=4.5,label+': body text');assert.ok(contrast(state.title.fg,band)>=4,label+': title');
 assert.ok(contrast(state.key.fg,band)>=4,label+': keys');assert.ok(contrast(state.muted.fg,band)>=3,label+': labels');
 assert.equal(state.title.bold,true);assert.equal(state.key.bold,true);
}
test('review hints use one cohesive themed surface for header, body and footer without changing structure',options,async t=>{
 const {runLua,remote}=await fixture(t);
 assert.ok(contrast(0x253040,0x131a24)>=1.28&&contrast(0x253040,0x131a24)<=1.6);
 await runLua(`vim.api.nvim_set_hl(0,'NormalFloat',{fg=0xcdcecf,bg=0x253040});vim.api.nvim_set_hl(0,'CursorLine',{bg=0x2d3f55});vim.api.nvim_set_hl(0,'DiffAdd',{bg=0x23332f})
  vim.api.nvim_set_hl(0,'Title',{fg=0x86abdc,bold=true});vim.api.nvim_set_hl(0,'Special',{fg=0x9d79d6});vim.api.nvim_set_hl(0,'Comment',{fg=0x738091})
  vim.api.nvim_exec_autocmds('ColorScheme',{});vim.wait(200);note.close();assert(note.show(parent,20,'A cached terse hint.','Hunk 1/2',function()end,function()end,'source.js:20'))
  note.focus();win=vim.api.nvim_get_current_win()`);
 const state=JSON.parse(await remote(roles));cohesive(state,'dark');assert.equal(state.body.bg,0x253040);assert.equal(state.body.italic,true);
 const view=JSON.parse(await remote(`vim.json.encode({global=vim.api.nvim_get_hl(0,{name='GlancePreviewNormal',link=false}),original=original,
  winbar=vim.wo[win].winbar,mapping=vim.wo[win].winhl,config=vim.api.nvim_win_get_config(win),glance=vim.api.nvim_get_hl(0,{name='GlanceWinBarTitle',link=false})})`));
 assert.deepEqual(view.global,view.original);assert.equal(view.glance.bold,true);
 assert.match(view.winbar,/%#PiIdeReviewHintTitle# Hunk 1\/2/);assert.equal(view.config.footer[0][0],'q');assert.match(view.winbar,/%#PiIdeReviewHintMuted#\s+source\.js:20/);
 for(const group of ['Normal','FoldColumn'])assert.match(view.mapping,new RegExp(group+':PiIdeReviewHintNormal'));
 for(const group of ['WinBar','FloatBorder','FloatFooter'])assert.match(view.mapping,new RegExp(group+':PiIdeReviewHintChrome'));
 assert.deepEqual(view.config.footer.map(chunk=>chunk[1]),['PiIdeReviewHintKey','PiIdeReviewHintMuted','PiIdeReviewHintKey','PiIdeReviewHintMuted','PiIdeReviewHintKey','PiIdeReviewHintMuted']);
 assert.equal(view.config.col,0);assert.equal(view.config.width,120);assert.equal(view.config.height,2);assert.equal(view.config.border[5][0],' ');
});
test('review-only colors refresh with themes and preserve explicit user overrides',options,async t=>{
 const {runLua,remote}=await fixture(t);
 await runLua(`vim.api.nvim_win_call(parent,function()vim.api.nvim_set_hl(0,'Normal',{fg=0x575279,bg=0xfaf4ed})end)
  for _,g in ipairs({'NormalFloat','CursorLine','Pmenu'})do vim.api.nvim_set_hl(0,g,{bg=0xfaf4ed})end
  vim.api.nvim_set_hl(0,'Title',{fg=0x286983,bold=true});vim.api.nvim_set_hl(0,'Special',{fg=0x907aa9});vim.api.nvim_set_hl(0,'Comment',{fg=0x9893a5})
  vim.api.nvim_exec_autocmds('ColorScheme',{})`);
 assert.equal(await remote("vim.wait(1000,function()local bg=vim.api.nvim_get_hl(0,{name='PiIdeReviewHintNormal',link=false}).bg;return bg and bg~=0x253040 and bg~=0x2b3b51 and bg~=0xfaf4ed end)"),'true');
 cohesive(JSON.parse(await remote(roles)),'light');
 await runLua(`vim.api.nvim_set_hl(0,'PiIdeReviewHintNormal',{fg=0xffffff,bg=0x334455});vim.api.nvim_exec_autocmds('ColorScheme',{})`);
 assert.equal(await remote("vim.wait(1000,function()return vim.api.nvim_get_hl(0,{name='PiIdeReviewHintNormal',link=false}).bg==0x334455 end)"),'true');
 await runLua("require('pi-ide.review_hint_style').refresh()");
 assert.equal(await remote("vim.api.nvim_get_hl(0,{name='PiIdeReviewHintNormal',link=false}).bg"),String(0x334455));
});
test('the hint surface never imitates cursor, selection or diff line highlights',options,async t=>{
 const {runLua,remote}=await fixture(t);
 await runLua(`vim.api.nvim_set_hl(0,'NormalFloat',{bg=0x253040});vim.api.nvim_set_hl(0,'CursorLine',{bg=0x253040});vim.api.nvim_set_hl(0,'Pmenu',{bg=0x131a24})
  vim.api.nvim_set_hl(0,'DiffChange',{bg=0x203a30});for _,g in ipairs({'PiIdeReviewHintNormal','PiIdeReviewHintTitle','PiIdeReviewHintMuted','PiIdeReviewHintKey','PiIdeReviewHintChrome'})do vim.api.nvim_set_hl(0,g,{})end
  require('pi-ide.review_hint_style').refresh()`);
 const state=JSON.parse(await remote(roles));cohesive(state,'avoid');
 const far=(a,b)=>Math.hypot(...[16,8,0].map(s=>((a>>s)&255)-((b>>s)&255)));
 for(const line of [0x253040,0x203a30])assert.ok(far(state.body.bg,line)>=10,'surface '+state.body.bg.toString(16)+' too close to '+line.toString(16));
});
test('themes without a suitable standard surface get a gentle derived tint with readable text',options,async t=>{
 const {runLua,remote}=await fixture(t);
 for(const palette of [{fg:0xcdcecf,bg:0x131a24},{fg:0x5c6a72,bg:0xeff1d4}]){
  await runLua(`vim.api.nvim_win_call(parent,function()vim.api.nvim_set_hl(0,'Normal',{fg=${palette.fg},bg=${palette.bg}})end)
   for _,g in ipairs({'NormalFloat','CursorLine'})do vim.api.nvim_set_hl(0,g,{bg=${palette.bg}})end
   vim.api.nvim_set_hl(0,'Pmenu',{fg=${palette.fg},bg=${palette.bg}});for _,g in ipairs({'Title','Special','Comment'})do vim.api.nvim_set_hl(0,g,{fg=${palette.fg}})end
   for _,g in ipairs({'PiIdeReviewHintNormal','PiIdeReviewHintTitle','PiIdeReviewHintMuted','PiIdeReviewHintKey','PiIdeReviewHintChrome'})do vim.api.nvim_set_hl(0,g,{})end
   require('pi-ide.review_hint_style').refresh()`);
  const state=JSON.parse(await remote(roles));cohesive(state,'derived '+palette.bg.toString(16));assert.equal(state.body.italic,true);
 }
});
test('walkthrough still uses its existing preview highlight mapping',options,async t=>{
 const {runLua,remote,path}=await fixture(t);
 await runLua(`note.reset();vim.api.nvim_set_current_win(parent);nav=require('pi-ide.navigation')
  nav.start({id='walk-color',title='Tour',show_notes=true,stops={{path=${luaVal(path)},line=20,note='Walkthrough note.'}}},{id=1})`);
 const mappings=JSON.parse(await remote(`(function()local out={};for _,w in ipairs(vim.api.nvim_list_wins())do if vim.api.nvim_win_get_config(w).relative~=''then out[#out+1]=vim.wo[w].winhl end end;return vim.json.encode(out)end)()`));
 assert.ok(mappings.some(m=>m.includes('Normal:GlancePreviewNormal')));
 assert.ok(mappings.every(m=>!m.includes('PiIdeReviewHintNormal')));
 assert.equal(await remote("vim.deep_equal(vim.api.nvim_get_hl(0,{name='GlancePreviewNormal',link=false}),original)"),'true');
 await runLua("nav.move('end')");
});
