package com.galact.pictureocr.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/** 仅用于把相机拍摄结果通过 content:// 临时提供给 WebView 文件选择器，不上传到外部。 */
public class PhotoProvider extends ContentProvider {
    public static final String AUTHORITY = "com.galact.pictureocr.mobile.photos";
    public static final String CAPTURE_DIR = "captures";

    public static File captureDir(android.content.Context context) {
        File dir = new File(context.getCacheDir(), CAPTURE_DIR);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    public static File updateDir(android.content.Context context) {
        File dir = new File(context.getCacheDir(), "updates");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private File fileFor(Uri uri) {
        if (uri == null) return null;
        java.util.List<String> segments = uri.getPathSegments();
        if (segments == null || segments.size() < 2) return null;
        String kind = segments.get(0);
        String name = segments.get(1);
        if (name == null || !name.matches("[A-Za-z0-9._-]+")) return null;
        if ("captures".equals(kind)) return new File(captureDir(getContext()), name);
        if ("updates".equals(kind)) return new File(updateDir(getContext()), name);
        return null;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        String name = uri == null ? "" : String.valueOf(uri.getLastPathSegment()).toLowerCase();
        if (name.endsWith(".apk")) return "application/vnd.android.package-archive";
        if (name.endsWith(".png")) return "image/png";
        if (name.endsWith(".webp")) return "image/webp";
        return "image/jpeg";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = fileFor(uri);
        if (file == null || !file.exists()) return null;
        String[] columns = projection != null ? projection : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) row[i] = file.getName();
            else if (OpenableColumns.SIZE.equals(columns[i])) row[i] = file.length();
            else row[i] = null;
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = fileFor(uri);
        if (file == null) throw new FileNotFoundException("invalid photo uri");
        boolean write = mode != null && (mode.contains("w") || mode.contains("t"));
        if (!write && !file.exists()) throw new FileNotFoundException("photo not found");
        int flags = write
                ? (ParcelFileDescriptor.MODE_CREATE | ParcelFileDescriptor.MODE_TRUNCATE | ParcelFileDescriptor.MODE_WRITE_ONLY)
                : ParcelFileDescriptor.MODE_READ_ONLY;
        return ParcelFileDescriptor.open(file, flags);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
