import { initializeApp } from 'firebase/app';
import { GoogleAuthProvider, getAuth } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import bundledConfig from '../firebase-applet-config.json';

const viteEnv =
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env || {};

function readFirebaseEnv(key: string, fallback: string): string {
  const value = String(viteEnv[key] || '').trim();
  return value || fallback;
}

export const firebaseRuntimeConfig = {
  apiKey: readFirebaseEnv('VITE_FIREBASE_API_KEY', bundledConfig.apiKey),
  authDomain: readFirebaseEnv('VITE_FIREBASE_AUTH_DOMAIN', bundledConfig.authDomain),
  projectId: readFirebaseEnv('VITE_FIREBASE_PROJECT_ID', bundledConfig.projectId),
  storageBucket: readFirebaseEnv('VITE_FIREBASE_STORAGE_BUCKET', bundledConfig.storageBucket),
  messagingSenderId: readFirebaseEnv(
    'VITE_FIREBASE_MESSAGING_SENDER_ID',
    bundledConfig.messagingSenderId
  ),
  appId: readFirebaseEnv('VITE_FIREBASE_APP_ID', bundledConfig.appId),
  measurementId: readFirebaseEnv(
    'VITE_FIREBASE_MEASUREMENT_ID',
    bundledConfig.measurementId || ''
  ),
};

export const firebaseDatabaseId = readFirebaseEnv(
  'VITE_FIREBASE_DATABASE_ID',
  bundledConfig.firestoreDatabaseId || ''
);

if (!firebaseRuntimeConfig.apiKey || !firebaseRuntimeConfig.projectId) {
  console.error(
    'Konfigurasi Firebase belum lengkap. Pastikan variabel VITE_FIREBASE_* atau firebase-applet-config.json sudah terisi.'
  );
}

const app = initializeApp(firebaseRuntimeConfig);
export const db = firebaseDatabaseId
  ? getFirestore(app, firebaseDatabaseId)
  : getFirestore(app);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
