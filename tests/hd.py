"""Production worker in Vite dev. Compare known sharp product silhouette at tile seams."""
import os, shutil
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path=shutil.which("chromium"))
    p=b.new_page()
    p.goto(os.getenv("PIC_URL","http://localhost:5173"))
    result=p.evaluate("""async () => {
        const {cutout}=await import('/cutout.js')
        const c=document.createElement("canvas")
        const w=c.width=2049,h=c.height=1350
        const g=c.getContext("2d")
        g.fillStyle='white'
        g.fillRect(0,0,w,h)
        g.fillStyle='#0548ab'
        g.beginPath();g.arc(1024,675,505,0,2*Math.PI);g.fill();
        const file=new File([await new Promise(resolve=>c.toBlob(resolve))],"part.png")
        const img=new Image();img.src=URL.createObjectURL(file);await img.decode()
        const ref=g.getImageData(0,0,w,h).data
        const measure=async hd=>{
          const out=await cutout(file,false,hd,img);
          const d=out.getContext("2d").getImageData(0,0,w,h).data
          let error=0, seam=0
          for(let i=0;i<d.length;i+=4){
            const diff=Math.abs((ref[i]<128?255:0)-d[i+3])/255
            error+=diff
            if((i/4)%w===1024) seam+=diff
          }
          return [error,seam]
        }
        return [await measure(false),await measure(true),await measure(false)]
    }""")
    print(result)
    baseline,hd,again=result
    assert baseline==again
    assert hd[0]<baseline[0] and hd[1]<20
    b.close()
