export type { ApiConfig, AuthConfig, ClientConfig, NetworkType, ProviderType } from '@fairmint/canton-node-sdk';

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return String(error);
}

export interface PackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  'peer-dependencies'?: Record<string, string>;
  publishConfig?: { access?: string };
  [key: string]: unknown;
}

export interface NetworkContractData {
  contractId?: string;
  templateId?: string;
  [key: string]: unknown;
}

export interface ContractIdJson {
  mainnet?: NetworkContractData;
  devnet?: NetworkContractData;
}
