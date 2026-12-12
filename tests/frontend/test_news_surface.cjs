
'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
test('Studio mounts one ranking iframe, retains it while hidden and removes it on teardown',()=>{
  const children=[];
  const attrs = new Set();
  const studio = {toggleAttribute(key, on) {if (on) attrs.add(key); else attrs.delete(key);}, removeAttribute:key => attrs.delete(key)};
  const host={closest:selector => selector === '#ce-studio' ? studio : null, append(frame){children.push(frame);frame.parentNode=this;}};
  const frame={remove(){children.splice(children.indexOf(this),1);this.parentNode=null;}};
  const document={createElement(tag){assert.equal(tag,'iframe');return frame;}};
  const window={};
  vm.runInNewContext(fs.readFileSync('web/workspace/news-surface.js','utf8'),{window,document});
  assert.deepEqual(Object.keys(window.NewsSurface),['mountWorkspace']);
  const surface=window.NewsSurface.mountWorkspace(host);
  surface.setVisible(false);
  assert.equal(children.length,0);
  surface.setVisible(true);
  assert.equal(attrs.has('data-news-active'), true);
  assert.deepEqual(children,[frame]);
  assert.equal(frame.src,'/news?embedded=1&view=hot');
  assert.equal(frame.className,'ce-hot-frame');
  assert.equal(frame.hidden,false);
  surface.setVisible(false);
  assert.equal(attrs.has('data-news-active'), false);
  assert.equal(frame.hidden,true);
  surface.setVisible(true);
  assert.deepEqual(children,[frame]);
  assert.equal(frame.hidden,false);
  surface.destroy();
  assert.equal(attrs.has('data-news-active'), false);
  assert.equal(children.length,0);
});

test('scoped CSS defines root variables, theme and embedded sizing on :scope',()=>{
  const css=fs.readFileSync('web/workspace/news-reader.css','utf8');assert.match(css,/@scope \(.news-reader-root\)/);assert.match(css,/:scope\{color-scheme:light;--bg:/);assert.match(css,/:scope\[data-theme=dark\]/);assert.match(css,/:scope\[data-embedded=true\] #news-room\{height:100%/);assert.doesNotMatch(css,/\.news-reader-root\[data-(?:theme|embedded)/);
  assert.match(fs.readFileSync('web/workspace/studio-preview.css','utf8'),/ce-news-surface/);
});

test('news text remains legible on black and white behind either workbench theme', () => {
  const shell = fs.readFileSync('web/workspace/studio-preview.css', 'utf8');
  const engine = fs.readFileSync('web/workbench-engine/src/renderer/src/web/platform-workbench.css', 'utf8');
  const [_, base, variable] = shell.match(/--ce-news-panel-amount:calc\(([\d.]+)% \+ ([\d.]+)% \* var\(--ce-workbench-effective-opacity,1\)\)/);
  const inkShare = Number(shell.match(/--ce-news-muted:color-mix\(in srgb,var\(--ce-text\) ([\d.]+)%/)[1]) / 100;
  function mix(a, b, weight) { return a.map((v, i) => v * weight + b[i] * (1 - weight)); }
  function luminance(color) {
    const linear = color.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
  }
  function contrast(first, second) {
    const [bright, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return (bright + .05) / (dark + .05);
  }
  for (const selector of [':root:has(.platform-project-entry)', ':root.dark:has(.platform-project-entry)']) {
    const palette = engine.split(selector + ' {')[1].split('}')[0];
    function token(name) {
      const hex = palette.match(new RegExp('--ce-workbench-' + name + ': #([0-9a-f]+)'))[1];
      return hex.match(/../g).map(pair => parseInt(pair, 16));
    }
    const panel = token('panel'), ink = token('ink'), selected = token('selected');
    const muted = mix(ink, token('muted'), inkShare);
    for (const backdrop of [[0,0,0], [255,255,255]]) {
      for (const opacity of [0, .38, 1]) {
        const canvas = mix(panel, backdrop, (Number(base) + Number(variable) * opacity) / 100);
        assert.ok(contrast(ink, canvas) >= 4.5, selector + ' text');
        assert.ok(contrast(muted, canvas) >= 4.5, selector + ' secondary text');
        assert.ok(contrast(ink, mix(selected.slice(0,3), canvas, selected[3] / 255)) >= 4.5, selector + ' selected view');
      }
    }
  }
});

test('selected reading tabs keep their explicit foreground above Studio inherited button color',()=>{
  const css=fs.readFileSync('web/workspace/news-reader.css','utf8');
  assert.match(css,/#news-room \.toolbar nav button\[aria-pressed=true\]\{background:var\(--chosen\);color:var\(--on\)\}/);
  assert.match(fs.readFileSync('web/workspace/studio-preview.css','utf8'),/:where\(#ce-studio\) :is\(button,input,textarea,select\)\{font:inherit;color:inherit\}/);
});

test('research selected topics, steps and submit retain explicit on-color above Studio buttons',()=>{
  const css=fs.readFileSync('web/workspace/news-reader.css','utf8');
  for(const selector of ['.research-topics button[aria-pressed=true]','.research-steps button[aria-pressed=true]','.research-query-row button']) {
    const start=css.indexOf('#research-panel '+selector+'{');assert.notEqual(start,-1,selector);
    const declarations=css.slice(start,css.indexOf('}',start));assert.match(declarations,/background:var\(--chosen\)/);assert.match(declarations,/color:var\(--on\)/);
  }
});

test('the compatibility reader retains its assets without exposing a second news entry',()=>{
  const html=fs.readFileSync('web/workspace/news-reader.html','utf8');for(const id of ['source-settings','source-filter','group-filter','stream','search','pet-dial','refresh-feeds','refresh'])assert.match(html,new RegExp('id="'+id+'"'));
  for(const module of ['news-sections.js','news-search.js','news-pet-wheel.js','news-settings.js'])assert.ok(html.includes(module));
  const ranking=fs.readFileSync('web/workspace/hot.html','utf8');
  assert.match(ranking,/id="hot-source-settings"/);
  assert.doesNotMatch(ranking,/hot-news-reader|新闻阅读室/);
  assert.doesNotMatch(fs.readFileSync('web/workspace/studio-preview.js','utf8'),/createElement\('iframe'\)/);
});
