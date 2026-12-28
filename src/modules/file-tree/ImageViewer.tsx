import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import type { FileTreeImageSelection } from '@/shared/types';
import { Dialog } from '@/shared/ui/Dialog';
import { ImageLightbox } from '@/shared/ui/ImageLightbox';
import { ZoomableImageStage } from '@/shared/ui/ZoomableImageStage';

type ImageViewerProps = {
  file: FileTreeImageSelection;
  onClose: () => void;
};

/** Rendered by FileTree to preview an image file picked in the tree. */
export default function ImageViewer({ file, onClose }: ImageViewerProps) {
  // FileTree removes the dialog on close instead of leaving a mounted trigger.
  useEffect(() => {
    const previous = document.activeElement;
    return () => {
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <Dialog defaultOpen onOpenChange={open => { if (!open) onClose(); }}>
      <ImageLightbox name={file.name} path={file.path}>
        <TreeImage key={`${file.projectId}:${file.path}`} file={file} />
      </ImageLightbox>
    </Dialog>
  );
}

function TreeImage({ file }: { file: FileTreeImageSelection }) {
  const { t } = useTranslation('codeEditor');
  // The dialog stays dismissible while authenticated bytes load or after a failure.
  const [url, setUrl] = useState<string | null>(null);
  // Distinguish a failed request from one that has not yet returned.
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let objectUrl: string | undefined;
    const controller = new AbortController();
    const { signal } = controller;

    async function loadImage() {
      try {
        const response = await api.readFileBlob(file.projectId, file.path, { signal });
        if (!response.ok) throw new Error(String(response.status));
        const blob = await response.blob();
        if (signal.aborted) return;
        const generic = !blob.type || blob.type === 'application/octet-stream';
        const image = generic && /\.svg$/i.test(file.name) ? new Blob([blob], { type: 'image/svg+xml' }) : blob;
        objectUrl = URL.createObjectURL(image);
        setUrl(objectUrl);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }

    void loadImage();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.projectId, file.path, file.name]);

  return url ? <ZoomableImageStage src={url} alt={file.name} /> : (
    <p className="m-auto p-4 text-center text-sm text-muted-foreground">
      {failed ? t('filePreview.error') : t('filePreview.loading')}
    </p>
  );
}
