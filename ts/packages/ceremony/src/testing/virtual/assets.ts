// Default stand-in for the build-generated asset manifest; tests needing entries mock the module.
import type { AssetRequest } from '../../assets/index.js'

export const urls: Record<string, string> = {}
export const requestsByProfile: Record<string, readonly AssetRequest[]> = {}
export const allowedRequests: readonly AssetRequest[] = []
export const documents: Record<string, { body: string; headers: Record<string, string> }> = {}
