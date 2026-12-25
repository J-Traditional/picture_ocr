import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export function LanPhotoBatch({ files, cancel, send }: { files: File[]; cancel: () => void; send: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [urls, setUrls] = useState<string[]>([]);
  const [selected, select] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    const sources = files.map(file => URL.createObjectURL(file));
    setUrls(sources);
    dialog.current?.showModal();
    return () => sources.forEach(url => URL.revokeObjectURL(url));
  }, [files]);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const previousZoom = useRef(1);
  useLayoutEffect(() => {
    const node = stage.current;
    if (node && zoom > 1) {
      const x = anchor.current?.x ?? node.clientWidth / 2;
      const y = anchor.current?.y ?? node.clientHeight / 2;
      const ratio = zoom / previousZoom.current;
      node.scrollLeft = (node.scrollLeft + x) * ratio - x;
      node.scrollTop = (node.scrollTop + y) * ratio - y;
    }
    previousZoom.current = zoom;
    anchor.current = null;
  }, [zoom]);
  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    let initial = 0;
    function pinch(event: TouchEvent) {
      if (event.touches.length !== 2 || !node) return;
      event.preventDefault();
      const [a,b] = event.touches;
      const distance = Math.hypot(a.clientX-b.clientX, a.clientY-b.clientY);
      if (event.type === 'touchstart') initial = distance / (node.scrollWidth / node.clientWidth);
      else if (initial) {
        const rect = node.getBoundingClientRect();
        anchor.current = { x: (a.clientX + b.clientX) / 2 - rect.left, y: (a.clientY + b.clientY) / 2 - rect.top };
        setZoom(Math.min(8, Math.max(1, distance / initial)));
      }
    }
    node.addEventListener('touchstart', pinch, { passive:false });
    node.addEventListener('touchmove', pinch, { passive:false });
    return () => { node.removeEventListener('touchstart', pinch); node.removeEventListener('touchmove', pinch); };
  }, [selected]);
  const close = () => { select(null); setZoom(1); };
  return <dialog ref={dialog} aria-label="上传前预览" className="m-auto w-[94vw] max-w-lg rounded-2xl p-4 backdrop:bg-black/60" onCancel={event => { event.preventDefault(); if (selected === null) cancel(); else close(); }}>
    {selected === null ? <>
      <h2 className="mb-3 font-semibold">已选 {files.length} 张照片</h2>
      <div className="grid max-h-[55dvh] grid-cols-3 gap-2 overflow-auto">{urls.map((url,i) => <button key={url} aria-label={`查看第 ${i+1} 张`} onClick={() => select(i)}><img loading="lazy" className="aspect-square w-full rounded-lg object-cover" src={url} alt="" /></button>)}</div>
      <div className="mt-4 flex justify-between"><button className="px-4" onClick={cancel}>取消</button><button className="rounded-xl bg-blue-700 px-5 py-3 text-white" onClick={send}>上传 {files.length} 张</button></div>
    </> : <>
      <div ref={stage} className="h-[65dvh] overflow-auto bg-black"><img className="max-w-none object-contain" style={{ width:`${zoom*100}%`, height:`${zoom*100}%` }} src={urls[selected]} alt={`第 ${selected+1} 张`} /></div>
      <div className="flex justify-between pt-3"><button className="p-3" onClick={() => setZoom(zoom > 1 ? 1 : 3)}>{zoom > 1 ? '还原' : '放大'}</button><button className="p-3" onClick={close}>关闭大图</button></div>
    </>}
  </dialog>;
}
