"""Representative sample, paired previews, URL cleanup and approval scope."""
import shutil
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_content("<body></body>")
    for sheet in ("style.css", "gallery.css"):
        page.add_style_tag(path=root / sheet)
    script = (root / "gallery.js").read_text().replace('import "./gallery.css";', '')
    page.add_script_tag(content=script.replace("export function", "function"))
    page.evaluate("""()=>{
      const active=new Set()
      window.urlCount=()=>active.size
      const create=URL.createObjectURL, revoke=URL.revokeObjectURL
      URL.createObjectURL=file=>{ const u=create(file); active.add(u); return u }
      URL.revokeObjectURL=u=>{ active.delete(u); revoke(u) }
      window.items=Array.from({length:101},(_,k)=>{
        const p={data:{SKU:'SKU-'+k},files:Array.from({length:4},(_,i)=>new File(
          ['<svg xmlns="http://www.w3.org/2000/svg" width="50" height="30"/>'],k+'-'+i+'.svg',{type:'image/svg+xml'}))}
        return p.files.map((_,i)=>({i,p,status:'pending'}))
      }).flat()
      openGallery({items,getStatus:item=>item.status,
        setStatus:(item,status)=>item.status=status,
        render:async()=>({canvas:document.createElement('canvas')})
      })
    }""")
    page.select_option('[aria-label="审核状态"]', "pending")
    page.click(".select-filtered")
    page.click(".sample")
    assert page.locator(".review-card").count() == 10
    assert page.locator(".clear-selection").is_disabled()
    page.click(".pairs")
    page.wait_for_function("urlCount()===10 && [...document.querySelectorAll('.gallery-source img')].every(i=>i.naturalWidth)")
    page.click(".select-filtered")
    page.keyboard.press("a")
    assert page.evaluate("""()=>{
        const approved=items.filter(i=>i.status==='approved')
        return approved.length===10 && new Set(approved.map(i=>i.p)).size===10 &&
            new Set(approved.map(i=>i.i)).size===4
    }""")
    assert page.evaluate("urlCount()") == 0
    assert page.locator(".review-card").count() == 0
    page.click(".sample")
    assert page.locator(".review-card").count() == 12
    page.keyboard.press("Escape")
    page.wait_for_function("urlCount()===0")
    assert not errors, errors
    browser.close()
