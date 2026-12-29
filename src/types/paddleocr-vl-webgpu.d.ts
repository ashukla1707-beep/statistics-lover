declare module '@sotaocr/paddleocr-vl-webgpu/diagnostics' {
  export const MODEL_DOWNLOAD_BYTES: number
  export const RECOMMENDED_DEVICE_MEMORY_GB: number
  export const MIN_STORAGE_BYTES: number
  export const MIN_BUFFER_BYTES: number
  export const MIN_STORAGE_BUFFER_BYTES: number
  export interface BrowserDiagnostic {
    status: 'ready' | 'limited' | 'unsupported'
    memory: 'enough' | 'limited' | 'unknown'
    webgpu: boolean
    adapter: boolean
    shaderF16: boolean
    deviceMemoryGB: number | null
    jsHeapLimitBytes: number | null
    storageAvailableBytes: number | null
    maxBufferSize: number | null
    maxStorageBufferBindingSize: number | null
    reasons: string[]
  }
  export function diagnoseBrowser(): Promise<BrowserDiagnostic>
}
declare module '@sotaocr/paddleocr-vl-webgpu' {
  export interface PaddleOcrProgress {
    kind: 'download' | 'inference'
    asset?: string
    assetLoadedBytes?: number
    assetTotalBytes?: number | null
    modelLoadedBytes?: number
    modelTotalBytes?: number
    fromPersistentCache?: boolean
    stage?: string
    detail?: string
  }
  export interface PaddleOcrResult {
    text: string
    generationMs: number
    tokensPerSecond: number
    visionTokens: number
    promptTokens: number
    elapsedMs: number
  }
  export interface PaddleOcrVlEngine {
    recognizeCanvas(
      canvas: HTMLCanvasElement,
      options?: {
        task?: 'ocr' | 'table' | 'formula' | 'chart'
        maxGeneratedTokens?: number
        onProgress?: (update: PaddleOcrProgress) => void
      },
    ): Promise<PaddleOcrResult>
    dispose(): Promise<void>
  }
  export function createPaddleOcrVlEngine(): Promise<PaddleOcrVlEngine>
}
