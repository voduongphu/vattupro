import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';
import {
  Printer,
  FileSpreadsheet,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import {
  type MgmerRecord,
  MGMER_DEFAULT_PROJECT_TITLE,
  MGMER_DEFAULT_LOCATION_VI,
  MGMER_DEFAULT_LOCATION_EN,
  MGMER_DEFAULT_SIGNER_SUBCONTRACTOR,
  MGMER_DEFAULT_SIGNER_CONSORTIUM,
  MGMER_DEFAULT_SIGNER_PTSC_LP,
  MGMER_DEFAULT_SIGNER_OWNER,
  formatMgmerBilingualDate
} from '../../utils/mgmerGenerator';
import { roundQty } from '../../utils/additiveMerge';
import {
  setActivePrintFormHeader,
  syncPrintPageMarginStyle
} from '../../utils/printPageHeaders';

export interface MgmerPrintOverrides {
  mgmerCode?: string;
  system?: string;
  referencePyc?: string;
  date?: string;
  receivingParty?: string;
  deliveringPartyVi?: string;
  deliveringPartyEn?: string;
  remarkText?: string;
  signerSubcontractor?: string;
  signerConsortium?: string;
  signerPtscLp?: string;
  signerOwner?: string;
}

interface MgmerPrintModalProps {
  isOpen: boolean;
  onClose: () => void;
  record: MgmerRecord | null;
}

const PRINT_PREVIEW_PAGE_SIZE = 200;

function formatMgmerQty(val?: number): string {
  const num = Number(val);
  if (!Number.isFinite(num)) return '0.00';
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

export function exportMgmerToExcel(
  record: MgmerRecord,
  overrides: MgmerPrintOverrides = {}
): void {
  const mgmerCode = (overrides.mgmerCode ?? record.mgmerCode).trim() || record.mgmerCode;
  const system = (overrides.system ?? record.system).trim();
  const refDoc = (overrides.referencePyc ?? record.referencePyc).trim();
  const dateStr = (overrides.date ?? record.date).trim();
  const receivingParty = (overrides.receivingParty ?? record.receivingParty).trim();
  const deliveringVi = (overrides.deliveringPartyVi ?? record.deliveringPartyVi).trim();
  const deliveringEn = (overrides.deliveringPartyEn ?? record.deliveringPartyEn).trim();
  const bilingualDate = formatMgmerBilingualDate(
    dateStr,
    MGMER_DEFAULT_LOCATION_VI,
    MGMER_DEFAULT_LOCATION_EN
  );

  const totalQty = roundQty(
    record.items.reduce((acc, it) => acc + roundQty(it.quantity), 0)
  );

  const rows: Array<Array<string | number>> = [
    [MGMER_DEFAULT_PROJECT_TITLE],
    [bilingualDate.vi],
    [bilingualDate.en],
    ['BIÊN BẢN GIAO NHẬN HÀNG HÓA, VẬT TƯ, THIẾT BỊ'],
    ['MINUTES OF GOODS, MATERIALS, EQUIPMENT RECEIPT'],
    [`Số/No: ${mgmerCode}`],
    [`Hạng mục/system: ${system}`],
    [`Tài liệu tham chiếu/ Reference document: ${refDoc}`],
    [`Đơn vị tiếp nhận/Receiving Party : ${receivingParty}`],
    [`Đơn vị bàn giao: ${deliveringVi}`],
    [`Delivering Party: ${deliveringEn}`],
    [],
    [
      'STT',
      'Bản vẽ số / Drawing No',
      'Mã vật tư / Material Code',
      'Diễn giải / Material Descriptions',
      'Mã kiện hàng / Package No',
      'Đơn vị / Unit',
      'Số lượng / Quantity',
      'Chất lượng / Quality',
      'Ghi chú / Remark'
    ]
  ];

  record.items.forEach((it, idx) => {
    rows.push([
      idx + 1,
      it.drawingNo || '',
      it.materialCode || '',
      it.materialName || '',
      it.packageNo || '',
      it.unit || '',
      Number(roundQty(it.quantity).toFixed(2)),
      it.quality || '',
      it.remark || ''
    ]);
  });

  rows.push(['Total', 'Total', '', '', '', '', Number(totalQty.toFixed(2)), '', '']);
  rows.push([`Ghi chú/ Remark: ${overrides.remarkText ?? record.notes ?? ''}`]);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 30 },
    { wch: 22 },
    { wch: 36 },
    { wch: 16 },
    { wch: 10 },
    { wch: 14 },
    { wch: 14 },
    { wch: 18 }
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'MGMER');
  const safeFile = mgmerCode.replace(/[^A-Za-z0-9_-]/g, '_');
  XLSX.writeFile(wb, `${safeFile}.xlsx`);
}

export const MgmerPrintModal: React.FC<MgmerPrintModalProps> = ({
  isOpen,
  onClose,
  record
}) => {
  const [page, setPage] = useState(1);
  const [showCustomize, setShowCustomize] = useState(false);

  const [customMgmerCode, setCustomMgmerCode] = useState('');
  const [customSystem, setCustomSystem] = useState('');
  const [customRefDoc, setCustomRefDoc] = useState('');
  const [customDate, setCustomDate] = useState('');
  const [customReceivingParty, setCustomReceivingParty] = useState('');
  const [customDeliveringVi, setCustomDeliveringVi] = useState('');
  const [customDeliveringEn, setCustomDeliveringEn] = useState('');
  const [customRemark, setCustomRemark] = useState('');
  const [signerSubcontractor, setSignerSubcontractor] = useState(MGMER_DEFAULT_SIGNER_SUBCONTRACTOR);
  const [signerConsortium, setSignerConsortium] = useState(MGMER_DEFAULT_SIGNER_CONSORTIUM);
  const [signerPtscLp, setSignerPtscLp] = useState(MGMER_DEFAULT_SIGNER_PTSC_LP);
  const [signerOwner, setSignerOwner] = useState(MGMER_DEFAULT_SIGNER_OWNER);

  useEffect(() => {
    setPage(1);
    setShowCustomize(false);
    if (!record) return;
    setCustomMgmerCode(record.mgmerCode);
    setCustomSystem(record.system);
    setCustomRefDoc(record.referencePyc);
    setCustomDate(record.date);
    setCustomReceivingParty(record.receivingParty);
    setCustomDeliveringVi(record.deliveringPartyVi);
    setCustomDeliveringEn(record.deliveringPartyEn);
    setCustomRemark(record.notes || '');
    setSignerSubcontractor(
      record.signerSubcontractor !== undefined
        ? record.signerSubcontractor
        : MGMER_DEFAULT_SIGNER_SUBCONTRACTOR
    );
    setSignerConsortium(
      record.signerConsortium !== undefined
        ? record.signerConsortium
        : MGMER_DEFAULT_SIGNER_CONSORTIUM
    );
    setSignerPtscLp(
      record.signerPtscLp !== undefined
        ? record.signerPtscLp
        : MGMER_DEFAULT_SIGNER_PTSC_LP
    );
    setSignerOwner(
      record.signerOwner !== undefined
        ? record.signerOwner
        : MGMER_DEFAULT_SIGNER_OWNER
    );
  }, [record, isOpen]);

  // Configure A4 Landscape print margins & centered "Page X of Y" footer matching the official PDF
  useEffect(() => {
    if (!isOpen || !record) {
      setActivePrintFormHeader(null);
      return;
    }
    setActivePrintFormHeader({
      lines: [],
      pageSize: 'A4 landscape',
      horizontalMargin: '10mm',
      firstPageTopMargin: '8mm',
      bottomMargin: '12mm',
      preset: 'mgmer'
    });

    let savedTitle: string | null = null;
    const handleBeforePrint = () => {
      if (savedTitle === null) {
        savedTitle = document.title;
      }
      document.title = '\u00A0';
    };
    const handleAfterPrint = () => {
      if (savedTitle !== null) {
        document.title = savedTitle;
        savedTitle = null;
      }
    };
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);

    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
      if (savedTitle !== null) {
        document.title = savedTitle;
      }
      setActivePrintFormHeader(null);
    };
  }, [isOpen, record]);

  const items = record?.items || [];
  const totalPages = Math.max(1, Math.ceil(items.length / PRINT_PREVIEW_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  const visibleItems = useMemo(() => {
    const start = (safePage - 1) * PRINT_PREVIEW_PAGE_SIZE;
    return items.slice(start, start + PRINT_PREVIEW_PAGE_SIZE);
  }, [items, safePage]);

  const totalQty = useMemo(
    () => roundQty(items.reduce((acc, it) => acc + roundQty(it.quantity), 0)),
    [items]
  );

  if (!isOpen || !record) return null;

  const startRowNum = (safePage - 1) * PRINT_PREVIEW_PAGE_SIZE;
  const isLastPreviewPage = safePage === totalPages;
  const bilingualDate = formatMgmerBilingualDate(
    customDate || record.date,
    MGMER_DEFAULT_LOCATION_VI,
    MGMER_DEFAULT_LOCATION_EN
  );

  const handlePrint = () => {
    syncPrintPageMarginStyle(document.title);
    const prevTitle = document.title;
    let restored = false;
    const restoreTitle = () => {
      if (restored) return;
      restored = true;
      document.title = prevTitle;
      window.removeEventListener('afterprint', restoreTitle);
    };
    document.title = '\u00A0';
    window.addEventListener('afterprint', restoreTitle);
    window.print();
    window.setTimeout(restoreTitle, 300);
  };

  const handleExportExcel = () => {
    exportMgmerToExcel(record, {
      mgmerCode: customMgmerCode,
      system: customSystem,
      referencePyc: customRefDoc,
      date: customDate,
      receivingParty: customReceivingParty,
      deliveringPartyVi: customDeliveringVi,
      deliveringPartyEn: customDeliveringEn,
      remarkText: customRemark,
      signerSubcontractor,
      signerConsortium,
      signerPtscLp,
      signerOwner
    });
  };

  return createPortal(
    <div className="vtp-print-portal fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/75 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
      <ModalGuard title={`In MGMER: ${customMgmerCode || record.mgmerCode}`} onClose={onClose} />

      <div className="vtp-print-shell bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[1240px] max-h-[95dvh] flex flex-col overflow-hidden">
        {/* Top Action Bar (hidden when printing) */}
        <div className="print:hidden px-4 sm:px-5 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 bg-rose-100 text-rose-700 rounded-xl shrink-0">
              <Printer className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="font-bold text-slate-900 text-sm truncate">
                Xem &amp; In Biên Bản MGMER (Khổ A4 Ngang)
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                Số phiếu: <strong className="text-rose-700 font-mono">{customMgmerCode || record.mgmerCode}</strong> •{' '}
                PYC: <strong className="font-mono text-slate-700">{customRefDoc || record.referencePyc}</strong> •{' '}
                {items.length.toLocaleString('vi-VN')} dòng vật tư
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {totalPages > 1 && (
              <div className="flex items-center gap-1 px-2 py-1 rounded-lg bg-white border border-slate-200 text-xs">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="p-1 rounded hover:bg-slate-100 disabled:opacity-40"
                  title="Trang trước"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-1.5 font-mono text-[11px] text-slate-700">
                  {safePage}/{totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="p-1 rounded hover:bg-slate-100 disabled:opacity-40"
                  title="Trang sau"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowCustomize((v) => !v)}
              className={`flex items-center gap-1.5 px-3 py-1.5 h-[36px] rounded-lg text-xs font-semibold border transition ${
                showCustomize
                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Hiệu chỉnh thông tin in</span>
            </button>

            <button
              type="button"
              onClick={handleExportExcel}
              className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Xuất Excel</span>
            </button>

            <button
              type="button"
              onClick={handlePrint}
              className="flex items-center gap-1.5 px-3.5 py-1.5 h-[36px] bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold shadow-sm transition"
            >
              <Printer className="w-4 h-4" />
              <span>In MGMER (A4 Ngang)</span>
            </button>

            <ModalCloseButton onClick={onClose} />
          </div>
        </div>

        {/* Collapsible Pre-Print Customization Panel */}
        {showCustomize && (
          <div className="print:hidden px-4 sm:px-5 py-3 bg-amber-50/60 border-b border-amber-200/80 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs shrink-0">
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Số MGMER (Số/No)
              </label>
              <input
                type="text"
                value={customMgmerCode}
                onChange={(e) => setCustomMgmerCode(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Hạng mục / System
              </label>
              <input
                type="text"
                value={customSystem}
                onChange={(e) => setCustomSystem(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Tài liệu tham chiếu (PYC)
              </label>
              <input
                type="text"
                value={customRefDoc}
                onChange={(e) => setCustomRefDoc(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Ngày biên bản (YYYY-MM-DD)
              </label>
              <input
                type="date"
                value={customDate}
                onChange={(e) => setCustomDate(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Đơn vị tiếp nhận / Receiving Party
              </label>
              <input
                type="text"
                value={customReceivingParty}
                onChange={(e) => setCustomReceivingParty(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Ghi chú / Remark (cuối phiếu)
              </label>
              <input
                type="text"
                value={customRemark}
                onChange={(e) => setCustomRemark(e.target.value)}
                placeholder="Nhập ghi chú thêm (nếu có)..."
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Người ký 1 (PTSC Quảng Ngãi)
              </label>
              <input
                type="text"
                value={signerSubcontractor}
                onChange={(e) => setSignerSubcontractor(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Người ký 2 (Liên danh T08)
              </label>
              <input
                type="text"
                value={signerConsortium}
                onChange={(e) => setSignerConsortium(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Người ký 3 (PTSC Long Phú)
              </label>
              <input
                type="text"
                value={signerPtscLp}
                onChange={(e) => setSignerPtscLp(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Người ký 4 (Chủ đầu tư / Tư vấn CĐT)
              </label>
              <input
                type="text"
                value={signerOwner}
                onChange={(e) => setSignerOwner(e.target.value)}
                placeholder="Để trống nếu ký tay"
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>
        )}

        {/* A4 Landscape Paper Preview & Print Content */}
        <div className="vtp-print-paper flex-1 overflow-auto bg-slate-200/70 print:bg-white p-3 sm:p-6 print:p-0">
          <div
            data-no-translate="true"
            className="mx-auto bg-white shadow-lg print:shadow-none w-[277mm] max-w-full print:w-full px-6 py-5 print:px-0 print:py-0 text-black font-['Times_New_Roman',Times,serif]"
          >
            {/* Page 1 Header Banner (Logos + Project Title) */}
            <div className="grid grid-cols-[150px_1fr_205px] items-start gap-2">
              <div className="flex items-start justify-start pt-0.5">
                <img
                  src="/assets/mgmer-logo-lp1pp.png"
                  alt="PETROVIETNAM LP1PP"
                  className="h-[54px] w-auto object-contain"
                />
              </div>

              <div className="text-center pt-1">
                <div className="text-[16pt] font-bold tracking-wide uppercase leading-tight text-black">
                  {MGMER_DEFAULT_PROJECT_TITLE}
                </div>
              </div>

              <div className="flex items-start justify-end">
                <img
                  src="/assets/mgmer-logo-ptsc-tcc.png"
                  alt="PTSC - China Tianchen Engineering Corporation"
                  className="h-[52px] w-auto object-contain"
                />
              </div>
            </div>

            {/* Bilingual Date Line (right-aligned italic under project title) */}
            <div className="flex justify-end pr-[15%] -mt-3 mb-1">
              <div className="text-left italic text-[9.5pt] leading-[1.25] text-black">
                <div>{bilingualDate.vi}</div>
                <div>{bilingualDate.en}</div>
              </div>
            </div>

            {/* Main Bilingual Document Title */}
            <div className="text-center mt-0.5 mb-1.5">
              <div className="text-[13.5pt] font-bold uppercase leading-[1.2] text-black">
                BIÊN BẢN GIAO NHẬN HÀNG HÓA, VẬT TƯ, THIẾT BỊ
              </div>
              <div className="text-[13.5pt] font-bold italic uppercase leading-[1.2] text-black">
                MINUTES OF GOODS, MATERIALS, EQUIPMENT RECEIPT
              </div>
            </div>

            {/* Metadata Lines (Left-Aligned) */}
            <div className="pl-[6.5%] mb-2.5 text-[10pt] leading-[1.32] text-black space-y-0.5">
              <div className="font-bold text-[#dc2626] print:text-[#dc2626]">
                Số/No: {customMgmerCode || record.mgmerCode}
              </div>
              <div>
                Hạng mục/system: <span>{customSystem}</span>
              </div>
              <div>
                Tài liệu tham chiếu/ Reference document: <span>{customRefDoc}</span>
              </div>
              <div>
                Đơn vị tiếp nhận/<span className="italic">Receiving Party</span> :{' '}
                <span>{customReceivingParty}</span>
              </div>
              <div>
                Đơn vị bàn giao: <span>{customDeliveringVi}</span>
              </div>
              <div className="italic">
                Delivering Party: <span>{customDeliveringEn}</span>
              </div>
            </div>

            {/* Main 9-Column Bilingual Items Table */}
            <table className="vtp-voucher-table w-full border-collapse border border-black text-[9pt] leading-[1.22] text-black">
              <thead>
                <tr className="bg-white">
                  <th className="border border-black px-1 py-1.5 text-center font-bold w-[4.5%]">
                    STT
                  </th>
                  <th className="border border-black px-1.5 py-1.5 text-center font-bold w-[22%]">
                    <div>Bản vẽ số</div>
                    <div className="italic">Drawing No</div>
                  </th>
                  <th className="border border-black px-1.5 py-1.5 text-center font-bold w-[13.5%]">
                    <div>Mã vật tư</div>
                    <div className="italic">Material Code</div>
                  </th>
                  <th className="border border-black px-1.5 py-1.5 text-center font-bold w-[22%]">
                    <div>Diễn giải</div>
                    <div className="italic">Material Descriptions</div>
                  </th>
                  <th className="border border-black px-1.5 py-1.5 text-center font-bold w-[8%]">
                    <div>Mã kiện hàng</div>
                    <div className="italic">Package No</div>
                  </th>
                  <th className="border border-black px-1 py-1.5 text-center font-bold w-[5.5%]">
                    <div>Đơn vị</div>
                    <div className="italic">Unit</div>
                  </th>
                  <th className="border border-black px-1 py-1.5 text-center font-bold w-[7.5%]">
                    <div>Số lượng</div>
                    <div className="italic">Quantity</div>
                  </th>
                  <th className="border border-black px-1 py-1.5 text-center font-bold w-[6.5%]">
                    <div>Chất lượng</div>
                    <div className="italic">Quality</div>
                  </th>
                  <th className="border border-black px-1.5 py-1.5 text-center font-bold w-[10.5%]">
                    <div>Ghi chú</div>
                    <div className="italic">Remark</div>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.length === 0 ? (
                  <tr>
                    <td
                      colSpan={9}
                      className="border border-black px-2 py-4 text-center italic text-slate-500"
                    >
                      Không có dòng vật tư nào trong phiếu PYC này.
                    </td>
                  </tr>
                ) : (
                  visibleItems.map((it, idx) => (
                    <tr key={it.id || idx}>
                      <td className="border border-black px-1 py-1 text-center align-middle">
                        {startRowNum + idx + 1}
                      </td>
                      <td className="border border-black px-1.5 py-1 text-center align-middle break-words">
                        {it.drawingNo}
                      </td>
                      <td className="border border-black px-1.5 py-1 text-center align-middle break-words">
                        {it.materialCode}
                      </td>
                      <td className="border border-black px-1.5 py-1 text-center align-middle break-words">
                        {it.materialName}
                      </td>
                      <td className="border border-black px-1.5 py-1 text-center align-middle break-words">
                        {it.packageNo}
                      </td>
                      <td className="border border-black px-1 py-1 text-center align-middle">
                        {it.unit}
                      </td>
                      <td className="border border-black px-1 py-1 text-center align-middle tabular-nums">
                        {formatMgmerQty(it.quantity)}
                      </td>
                      <td className="border border-black px-1 py-1 text-center align-middle">
                        {it.quality}
                      </td>
                      <td className="border border-black px-1.5 py-1 text-center align-middle break-words">
                        {it.remark}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {isLastPreviewPage && (
                <tfoot>
                  <tr>
                    <td className="border border-black px-1 py-1.5 text-center align-middle">
                      Total
                    </td>
                    <td
                      colSpan={5}
                      className="border border-black px-1.5 py-1.5 text-center font-bold align-middle"
                    >
                      Total
                    </td>
                    <td className="border border-black px-1 py-1.5 text-center font-bold align-middle tabular-nums">
                      {formatMgmerQty(totalQty)}
                    </td>
                    <td className="border border-black px-1 py-1.5 text-center font-bold align-middle" />
                    <td className="border border-black px-1.5 py-1.5 text-center align-middle" />
                  </tr>
                </tfoot>
              )}
            </table>

            {/* Remark & 4-Party Signature Block (attached seamlessly beneath table on final page) */}
            {isLastPreviewPage && (
              <div className="vtp-signature-block -mt-[1px] w-full text-[9.5pt] leading-[1.25] text-black">
                {/* Remark row */}
                <div className="border border-black px-1.5 pt-2 pb-3 min-h-[46px]">
                  <div className="font-bold">
                    Ghi chú/ <span className="italic">Remark</span>
                  </div>
                  {customRemark.trim() && (
                    <div className="mt-1 font-normal whitespace-pre-wrap">{customRemark}</div>
                  )}
                </div>

                {/* 2-Group Header + 4-Signer Table */}
                <table className="w-full border-collapse border-x border-b border-black -mt-[1px] table-fixed">
                  <colgroup>
                    <col className="w-[7%]" />
                    <col className="w-[23.25%]" />
                    <col className="w-[23.25%]" />
                    <col className="w-[23.25%]" />
                    <col className="w-[23.25%]" />
                  </colgroup>
                  <tbody>
                    <tr>
                      <td
                        colSpan={3}
                        className="border border-black py-2.5 px-2 text-center font-bold uppercase"
                      >
                        BÊN TIẾP NHẬN/ <span className="italic">RECEIVING PARTY</span>
                      </td>
                      <td
                        colSpan={2}
                        className="border border-black py-2.5 px-2 text-center font-bold uppercase"
                      >
                        BÊN BÀN GIAO/ <span className="italic">DELIVERING PARTY</span>
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1.5 align-middle" />
                      <td className="border border-black px-2 py-1.5 text-center font-bold align-middle">
                        <div>Nhà thầu phụ PTSC Quảng Ngãi/</div>
                        <div>PTSC Quang Ngai Subcontractor</div>
                      </td>
                      <td className="border border-black px-2 py-1.5 text-center font-bold align-middle">
                        <div>Liên danh nhà thầu T08/</div>
                        <div>T08 Consortium PTSC-TCC</div>
                      </td>
                      <td className="border border-black px-2 py-1.5 text-center font-bold align-middle">
                        <div>PTSC LONG PHÚ/</div>
                        <div>PTSC LONG PHU</div>
                      </td>
                      <td className="border border-black px-2 py-1.5 text-center font-bold align-middle">
                        <div>Chủ đầu tư/ Tư Vấn CĐT</div>
                        <div>Owner/Owner&apos;s Consultant</div>
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-2 font-bold align-middle">
                        <div>Họ tên/</div>
                        <div className="italic">Name</div>
                      </td>
                      <td className="border border-black px-2 py-2 text-center font-bold align-middle">
                        {signerSubcontractor}
                      </td>
                      <td className="border border-black px-2 py-2 text-center font-bold align-middle">
                        {signerConsortium}
                      </td>
                      <td className="border border-black px-2 py-2 text-center font-bold align-middle">
                        {signerPtscLp}
                      </td>
                      <td className="border border-black px-2 py-2 text-center font-bold align-middle">
                        {signerOwner}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-2 font-bold align-middle h-[94px]">
                        <div>Chữ ký/</div>
                        <div className="italic">Signature</div>
                      </td>
                      <td className="border border-black h-[94px]" />
                      <td className="border border-black h-[94px]" />
                      <td className="border border-black h-[94px]" />
                      <td className="border border-black h-[94px]" />
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-2 font-bold align-middle">
                        <div>Ngày/</div>
                        <div className="italic">Date</div>
                      </td>
                      <td className="border border-black h-[34px]" />
                      <td className="border border-black h-[34px]" />
                      <td className="border border-black h-[34px]" />
                      <td className="border border-black h-[34px]" />
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            {/* Screen-only page indicator (actual print uses @page @bottom-center Page X of Y) */}
            <div className="print:hidden text-center text-[9pt] text-slate-600 mt-4">
              Page {safePage} of {totalPages}
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
