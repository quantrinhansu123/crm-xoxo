import { useState } from 'react';
import { ImageOff } from 'lucide-react';
import { getDrivePreviewUrl, getDriveThumbnailUrl, getDriveViewUrl, isDriveUrl } from '@/lib/driveMedia';
import { cn } from '@/lib/utils';

export function OrderPhotoImage({ url, alt, className }: { url: string; alt: string; className?: string }) {
    const src = isDriveUrl(url) ? getDriveThumbnailUrl(url) : url;
    const [failedSrc, setFailedSrc] = useState<string | null>(null);

    if (!src || failedSrc === src) {
        return (
            <span
                className={cn('flex items-center justify-center bg-muted text-muted-foreground', className)}
                role="img"
                aria-label={alt ? `Không xem được ảnh: ${alt}` : 'Không xem được ảnh'}
            >
                <ImageOff className="h-4 w-4" aria-hidden="true" />
            </span>
        );
    }

    return <img src={src} alt={alt} className={className} onError={() => setFailedSrc(src)} />;
}

export function OrderPhotoPreview({ url }: { url: string }) {
    const drivePreview = isDriveUrl(url) ? getDrivePreviewUrl(url) : null;
    if (!drivePreview) {
        return <OrderPhotoImage url={url} alt="Xem ảnh" className="min-h-24 w-full max-h-[70vh] object-contain" />;
    }

    return (
        <div className="bg-background">
            <iframe src={drivePreview} title="Xem ảnh trên Google Drive" className="h-[65vh] w-full border-0" />
            <a
                href={getDriveViewUrl(url) ?? drivePreview}
                target="_blank"
                rel="noopener noreferrer"
                className="block p-2 text-center text-sm text-primary underline"
            >
                Mở trên Google Drive
            </a>
        </div>
    );
}
