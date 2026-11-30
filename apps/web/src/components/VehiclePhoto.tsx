import { useEffect, useState } from "react";
import { apiBlob } from "../lib/api";

export default function VehiclePhoto({ filename, alt, className }: { filename: string; alt: string; className?: string }) {
  const [photo, setPhoto] = useState<{ filename: string; url: string | null } | null>(null);

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    apiBlob(`/photos/${encodeURIComponent(filename)}`)
      .then((blob) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setPhoto({ filename, url });
      })
      .catch(() => {
        if (active) setPhoto({ filename, url: null });
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [filename]);

  if (photo?.filename !== filename || !photo.url) {
    return <span className="block p-2 text-xs text-slate-500">{photo?.filename === filename ? "Foto nicht verfügbar" : "Foto lädt …"}</span>;
  }
  return <img src={photo.url} alt={alt} className={className} />;
}
