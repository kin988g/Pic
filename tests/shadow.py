"""Exercise shadow compositing, alpha guards, and UI in Chromium without a server."""
from pathlib import Path
import shutil
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = b.new_page()
    result = page.evaluate("""async code => {
        const url = URL.createObjectURL(new Blob([code],{type:"text/javascript"}));
        const {drawShadow, setupShadow} = await import(url);
        const panel = document.createElement("article");
        document.body.append(panel);
        let changes=0;
        const control = setupShadow(panel,()=>changes++);
        panel.querySelector("input").click();
        const config = control.get();
        control.set({enabled:true,opacity:60,softness:20,offset:0});
        const make = () => {
          const c = document.createElement("canvas");
          c.width=c.height=600;
          return c.getContext("2d");
        };
        const src=make(), dest=make();
        const pixel = (x,y) => dest.getImageData(x,y,1,1).data[3];
        const draw = () => drawShadow(dest,src.canvas,[100,100,400,400],[20,20,400,400],control.get());
        const empty = draw();
        src.fillRect(0,0,600,600);
        const opaque = draw();
        const clean = pixel(200,200);
        src.clearRect(0,0,600,600);
        src.fillRect(100,100,400,400);
        src.clearRect(200,200,200,200);
        const ok = draw();
        return [config.enabled,changes,empty,opaque,clean,ok,pixel(50,420),pixel(200,200),pixel(500,500),dest.filter,dest.globalAlpha];
    }""", (Path(__file__).resolve().parents[1]/"shadow.js").read_text())
    enabled, changes, empty, opaque, clean, ok, contact, hole, far, filt, alpha = result
    assert enabled and changes == 1, result
    assert empty and opaque and clean == 0 and not ok, result
    assert 10 < contact < 220 and hole == far == 0, result
    assert filt == "none" and alpha == 1, result
    print("Contact shadow passed", result)
    b.close()
