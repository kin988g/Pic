"""Exercise review UI and callbacks in Chromium without starting a server."""
import shutil
from pathlib import Path

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    page.set_default_timeout(4000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_content("<body></body>")
    for sheet in ("style.css", "gallery.css"):
        page.add_style_tag(path=root / sheet)
    script = (root / "gallery.js").read_text().replace('import "./gallery.css";', '')
    page.add_script_tag(content=script.replace("export function", "function"))
    page.evaluate("""()=>{
      const items=Array.from({length:25},(_,i)=>({
        i:0, p:{data:{SKU:'SKU-'+i},files:[new File(['<svg xmlns="http://www.w3.org/2000/svg" width="50" height="30"/>'],i+'.svg',{type:'image/svg+xml'})]},
        name:'默认', status:'pending'
      }))
      window.items=items
      openGallery({items,getStatus:item=>item.status,
        setStatus:(item,status)=>item.status=status,
        presetNames:['白底'],applyPreset:(items,name)=>items.forEach(it=>it.name=name),
        render:async(item)=>{
          const canvas=document.createElement('canvas')
          return {canvas,warnings:item===items[14]?['异常示例']:[]}
        },edit:item=>window.edited=item
      })
    }""")
    page.click(".pic-gallery .blue")
    page.wait_for_selector("text=检查完成")
    page.check(".page-check")
    page.keyboard.press("a")
    assert page.evaluate("items.filter(i=>i.status==='approved').length") == 12
    state = page.locator('[aria-label="审核状态"]')
    state.select_option("pending")
    page.click(".select-filtered")
    page.click('[data-review="rejected"] >> nth=0')
    assert page.evaluate("items.filter(i=>i.status==='rejected').length") == 13
    state.select_option("approved")
    page.click(".select-filtered")
    page.select_option('[aria-label="批量方案"]', "白底")
    page.click(".apply-preset")
    assert page.evaluate("items.filter(i=>i.status==='pending'&&i.name==='白底').length") == 12
    state.select_option("")
    page.click(".review-row button >> nth=0")
    page.wait_for_selector(".compare-result canvas")
    page.keyboard.press("ArrowRight")
    page.keyboard.press("x")
    page.keyboard.press("Escape")
    assert page.evaluate("items[1].status") == "excluded"
    page.check(".gallery-bar input[type=checkbox] >> nth=0")
    page.click(".gallery-box")
    assert page.evaluate("edited===items[14]")
    assert not errors, errors
    browser.close()
