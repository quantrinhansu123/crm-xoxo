import { createClient } from '@supabase/supabase-js';
import api from '@/lib/api';
import { buildDriveMediaUrl } from '@/lib/driveMedia';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
    console.warn('Missing Supabase environment variables');
}

export const supabase = createClient(supabaseUrl || '', supabaseAnonKey || '');

function isVideoFile(file: File): boolean {
    if (file.type.startsWith('video/')) return true;
    return /\.(mp4|webm|mov|m4v|ogg|avi|mkv)$/i.test(file.name);
}

function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || '');
            const base64 = result.includes(',') ? result.split(',')[1] : result;
            if (!base64) {
                reject(new Error('Không đọc được nội dung file'));
                return;
            }
            resolve(base64);
        };
        reader.onerror = () => reject(reader.error || new Error('Lỗi đọc file'));
        reader.readAsDataURL(file);
    });
}

/**
 * Upload ảnh/video thẳng lên Google Drive (không qua Supabase Storage).
 * Cần server có GOOGLE_DRIVE_APPSCRIPT_URL.
 */
export async function uploadFile(
    _bucket: string,
    path: string,
    file: File
): Promise<{ url: string | null; error: Error | null }> {
    try {
        const fileExt = file.name.split('.').pop() || (isVideoFile(file) ? 'mp4' : 'jpg');
        const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`;
        const base64 = await fileToBase64(file);

        // ~30MB file → ~40MB base64 (Apps Script quota)
        if (base64.length > 40 * 1024 * 1024) {
            throw new Error('File quá lớn để đẩy Drive (tối đa ~30MB)');
        }

        const driveRes = await api.post(
            '/media/to-drive-file',
            {
                base64,
                mimeType: file.type || (isVideoFile(file) ? 'video/mp4' : 'image/jpeg'),
                fileName,
                folder: path || 'media',
            },
            { timeout: 120_000 }
        );

        const drive = driveRes.data?.data;
        const driveId = drive?.driveFileId;
        if (!driveId && !drive?.playUrl && !drive?.driveLink) {
            throw new Error('Drive không trả về link file');
        }

        const url = driveId
            ? buildDriveMediaUrl(driveId, fileName)
            : `${drive?.playUrl || drive?.driveLink}#${fileName}`;

        return { url, error: null };
    } catch (error: any) {
        const message =
            error?.response?.data?.message ||
            error?.message ||
            'Lỗi upload lên Google Drive';
        return { url: null, error: new Error(message) };
    }
}

export async function deleteFile(
    bucket: string,
    filePath: string
): Promise<{ error: Error | null }> {
    try {
        // File mới nằm trên Drive — chỉ dọn nếu còn bản cũ trên Supabase Storage
        const { error } = await supabase.storage.from(bucket).remove([filePath]);
        if (error) throw error;
        return { error: null };
    } catch (error) {
        return { error: error as Error };
    }
}

export default supabase;
