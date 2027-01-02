import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { env } from '../config/env';
import { HttpError } from '../middleware/errorHandler';
import { toSlug } from './slug';

export const uploadFolder = path.resolve(process.cwd(), env.uploadDir);
if (!fs.existsSync(uploadFolder)) {
  fs.mkdirSync(uploadFolder, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadFolder),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.png';
    const base = toSlug(path.basename(file.originalname, ext)) || 'image';
    const unique = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    cb(null, `${base}-${unique}${ext}`);
  },
});

export const imageUpload = multer({
  storage,
  limits: { fileSize: env.maxFileSizeMb * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new HttpError(400, 'Only image files are allowed'));
    }
  },
});

const ALLOWED_KYC_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_KYC_MIMETYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const documentUpload = multer({
  storage,
  limits: { fileSize: env.maxFileSizeMb * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_KYC_EXTENSIONS.has(ext) && ALLOWED_KYC_MIMETYPES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new HttpError(400, 'Only PDF, JPG, PNG, or WebP KYC documents are allowed'));
    }
  },
});
