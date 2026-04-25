export type TunnelMode = 'off' | 'quick' | 'named' | 'static';

export interface TunnelStateFile {
  /** Public base URL without trailing slash (https://api.example.com) */
  publicUrl?: string;
  mode?: TunnelMode;
  updatedAt?: string;
}
