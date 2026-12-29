import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const src = readFileSync(new URL("../web/krea_style_gallery.js", import.meta.url), "utf8");
const items = Array.from({length:21}, (_, i) => ({name:"card"+i}));
const {page,key} = new Function("items", `
    const PAGE_SIZE=9;
    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    const filteredItems = () => items, currentLibraryItems = filteredItems;
    const findWidget = node => node.style;
    function render() {}
    ${src.slice(src.indexOf("function selectPage("),src.indexOf("function styleOutput("))}
    return {page:selectPage,key:handleGalleryKey};
`)(items);
for (const names of [[],["card3"],["card1","card11"]]) {
    const root = {focus(){}};
    const node = {_no8dKreaStyleCatalog:{},_no8dKreaStyleEls:{root},
        _no8dKreaSelection:new Set(names),_no8dKreaSelectionCleared:!names.length,
        style:Object.freeze({value:names[0]||""})};
    const press = keyName => key(node,{key:keyName,target:root,preventDefault(){},stopPropagation(){}});
    page(node,1,1);
    assert.equal(node._no8dKreaCursorName,"card9");
    press("ArrowLeft");
    assert.equal(node._no8dKreaStylePage,0);
    press("PageDown");
    press("End");
    assert.equal(node._no8dKreaCursorName,"card20");
    press("PageUp");
    press("Home");
    assert.equal(node._no8dKreaStylePage,0);
    assert.deepEqual([...node._no8dKreaSelection],names);
    assert.equal(node._no8dKreaSelectionCleared,!names.length);
    let clicks=0;
    node._no8dKreaCursorCard={dataset:{styleName:"card0"},click(){clicks++;}};
    press("Enter");
    assert.equal(clicks,1);
}
console.log("Style browsing tests passed");
