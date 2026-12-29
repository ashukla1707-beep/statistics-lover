import { describe, expect, it } from 'vitest'
import {
  formatVideoBytes,
  getLectureVideoMimeType,
  MAX_LECTURE_VIDEO_BYTES,
  validateLectureVideoFile,
} from './lectureVideoService'

function videoFile(name:string,type:string,size:number) {
  return { name, type, size } as File
}

describe('lecture video upload validation',()=>{
  it('accepts MP4 and WebM files with matching media types',()=>{
    expect(getLectureVideoMimeType(videoFile('lesson.mp4','video/mp4',100))).toBe('video/mp4')
    expect(getLectureVideoMimeType(videoFile('lesson.webm','video/webm',100))).toBe('video/webm')
  })

  it('uses the extension when the browser leaves MIME type blank',()=>{
    expect(getLectureVideoMimeType(videoFile('lesson.mp4','',100))).toBe('video/mp4')
  })

  it('rejects unsupported extensions and mismatched MIME types',()=>{
    expect(validateLectureVideoFile(videoFile('lesson.mov','video/quicktime',100))).toContain('MP4 or WebM')
    expect(validateLectureVideoFile(videoFile('lesson.mp4','video/webm',100))).toContain('MP4 or WebM')
  })

  it('rejects empty files',()=>{
    expect(validateLectureVideoFile(videoFile('lesson.mp4','video/mp4',0))).toContain('empty')
  })

  it('enforces the 45 MiB current-plan upload ceiling',()=>{
    expect(validateLectureVideoFile(videoFile('lesson.mp4','video/mp4',MAX_LECTURE_VIDEO_BYTES))).toBeNull()
    expect(validateLectureVideoFile(videoFile('lesson.mp4','video/mp4',MAX_LECTURE_VIDEO_BYTES+1))).toContain('45 MiB')
  })

  it('formats file sizes for the upload workspace',()=>{
    expect(formatVideoBytes(1024)).toBe('1 KB')
    expect(formatVideoBytes(1024*1024)).toBe('1.0 MB')
  })
})
