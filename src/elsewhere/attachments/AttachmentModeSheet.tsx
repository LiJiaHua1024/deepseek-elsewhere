import clsx from 'clsx'
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useAndroidBackInterception } from '../../app/useAndroidBackInterception.js'
import { IconCheckOutline16 } from '../../components/base/icons.js'
import type { ChatApiFormat } from '../../services/api/chatConfig.js'
import type { CustomAttachmentMode } from '../../services/chat/types.js'
import type { DraftAttachment } from '../../services/chat/drafts.js'
import { useElsewherePrefs } from '../preferences.js'
import { useText } from '../text.js'
import { NATIVE_PDF_MAX_BYTES } from './pdfExtract.js'
import styles from './AttachmentModeSheet.module.css'

type SheetProps = {
  kind: 'image' | 'pdf'
  attachment: DraftAttachment
  format: ChatApiFormat
  value?: CustomAttachmentMode
  onSelect: (mode?: CustomAttachmentMode) => void
  onPreview?: () => void
  onClose: () => void
}

const Option = ({
  title,
  description,
  selected,
  onClick,
}: {
  title: string
  description: string
  selected: boolean
  onClick: () => void
}) => (
  <button
    type="button"
    className={clsx(styles.option, selected && styles.optionSelected)}
    onClick={onClick}
  >
    <span className={styles.optionText}>
      <span className={styles.optionTitle}>{title}</span>
      <span className={styles.optionDescription}>{description}</span>
    </span>
    {selected ? (
      <span className={styles.check} aria-hidden="true">
        <IconCheckOutline16 />
      </span>
    ) : null}
  </button>
)

export const AttachmentModeSheet = ({
  kind,
  attachment,
  format,
  value,
  onSelect,
  onPreview,
  onClose,
}: SheetProps) => {
  const tx = useText()
  useAndroidBackInterception(true)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {onClose()}
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const sliceLongImage = useElsewherePrefs((state) => state.sliceLongImage)
  const customPdfMode = useElsewherePrefs((state) => state.customPdfMode)
  const probe = attachment.probe
  const slices = probe?.estimatedSlices ?? 0
  const pages = probe?.pageCount
  const image = kind === 'image'
  const title = image
    ? tx('长图发送方式', 'Long image mode')
    : tx('PDF 发送方式', 'PDF mode')
  const subtitle = image
    ? probe?.width && probe.height
      ? tx(
          '{width} × {height}，仅本次生效',
          '{width} × {height}, this attachment only',
          { width: probe.width, height: probe.height }
        )
      : tx('仅本次生效', 'This attachment only')
    : pages
      ? tx('共 {pages} 页，仅本次生效', '{pages} pages, this attachment only', { pages })
      : tx('仅本次生效', 'This attachment only')

  const imageValue = value ?? (sliceLongImage ? 'slice' : 'original')
  const pdfValue =
    value ??
    (format !== 'chat' && customPdfMode === 'auto' && attachment.size <= NATIVE_PDF_MAX_BYTES
      ? 'pdf_original'
      : 'pdf_text')

  return createPortal(
    <div
      className={styles.overlay}
      onClick={(event) => {
        if (event.target === event.currentTarget) {onClose()}
      }}
    >
      <section className={styles.sheet} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.handle} aria-hidden="true" />
        <header className={styles.header}>
          <div>
            <h2 className={styles.title}>{title}</h2>
            <p className={styles.subtitle}>{subtitle}</p>
          </div>
          <button type="button" className={styles.close} onClick={onClose}>
            {tx('关闭', 'Close')}
          </button>
        </header>
        {image ? (
          <>
            <Option
              title={tx('自动切分为 {slices} 片', 'Slice into {slices} parts', {
                slices: slices || 'N',
              })}
              description={tx('保持文字清晰，边缘保留少量重叠', 'Keeps text sharp with slight edge overlap')}
              selected={imageValue === 'slice'}
              onClick={() => {
                onSelect('slice')
                onClose()
              }}
            />
            <Option
              title={tx('按原图发送', 'Send original image')}
              description={tx('作为单张图片发送，文字可能较模糊', 'Send as one image; small text may be blurry')}
              selected={imageValue === 'original'}
              onClick={() => {
                onSelect('original')
                onClose()
              }}
            />
          </>
        ) : (
          <>
            <Option
              title={tx('本地提取文本', 'Extract text locally')}
              description={tx('仅发送文字内容，纯文本模型也能读', 'Sends text content only')}
              selected={pdfValue === 'pdf_text'}
              onClick={() => {
                onSelect('pdf_text')
                onClose()
              }}
            />
            <Option
              title={
                pages && pages > 12
                  ? tx('按页转为图片（前 12 页）', 'Render as images (first 12 pages)')
                  : tx('按页转为图片（{pages} 页）', 'Render as images ({pages} pages)', {
                      pages: pages ?? 'N',
                    })
              }
              description={tx('适合扫描件、手写题与图表较多的页面', 'Best for scans, handwriting and figure-heavy pages')}
              selected={pdfValue === 'pdf_images'}
              onClick={() => {
                onSelect('pdf_images')
                onClose()
              }}
            />
            {format !== 'chat' ? (
              <Option
                title={tx('按原文件发送', 'Send original file')}
                description={tx('需要当前模型接口原生支持 PDF 文件', 'Requires native PDF support from the current API')}
                selected={pdfValue === 'pdf_original'}
                onClick={() => {
                  onSelect('pdf_original')
                  onClose()
                }}
              />
            ) : null}
          </>
        )}
        {image && onPreview ? (
          <button
            type="button"
            className={styles.previewLink}
            onClick={() => {
              onClose()
              onPreview()
            }}
          >
            {tx('预览原图', 'Preview original')}
          </button>
        ) : null}
      </section>
    </div>,
    document.body
  )
}
