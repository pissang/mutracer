import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import type { VideoResult } from '../engine/animationExport';

export function VideoPreview({video, back}: {video: VideoResult; back(): void}) {
  const player = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = player.current!;
    const url = URL.createObjectURL(video.blob);
    element.src = url;
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    };
  }, [video]);
  return <>
    <video ref={player} className="export-video" controls autoPlay muted loop playsInline
      aria-label="Rendered video" onError={() => setFailed(true)} />
    {failed && <p className="hint hint--warn">Preview unavailable on this device. You can still save the video.</p>}
    <div className="actions">
      <span className="est mono">{(video.blob.size / 2 ** 20).toFixed(2)} MiB</span>
      <button className="btn" onClick={back}>Back</button>
      <button className="btn btn--primary" onClick={video.save}>
        <Download size={15} />Save {video.blob.type === 'video/mp4' ? 'MP4' : 'WebM'}
      </button>
    </div>
  </>;
}
