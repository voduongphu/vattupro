import React, { useEffect, useMemo, useState } from 'react';
import {
  Pencil,
  Plus,
  Trash2,
  RotateCcw,
  Save,
  Search,
  AlertCircle,
  Loader2,
  X
} from 'lucide-react';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import { PaginationBar } from '../common/PaginationBar';
import { SmoothInput } from '../common/SmoothInput';
import {
  type MgmerRecord,
  type MgmerItemDetail,
  type MgmerOverride,
  MGMER_DEFAULT_SIGNER_SUBCONTRACTOR,
  MGMER_DEFAULT_SIGNER_CONSORTIUM,
  MGMER_DEFAULT_SIGNER_PTSC_LP,
  MGMER_DEFAULT_SIGNER_OWNER
} from '../../utils/mgmerGenerator';
import {
  buildNormalizedSearchTerms,
  matchesSearchField,
  roundQty
} from '../../utils/additiveMerge';

interface MgmerEditModalProps {
  isOpen: boolean;
  record: MgmerRecord | null;
  isAdmin: boolean;
  editorName: string;
  onClose: () => void;
  onSave: (override: MgmerOverride) => Promise<void> | void;
  onResetToOriginal?: (pycGroupKey: string) => Promise<void> | void;
}

const EDIT_PAGE_SIZE = 25;

export const MgmerEditModal: React.FC<MgmerEditModalProps> = ({
  isOpen,
  record,
  isAdmin,
  editorName,
  onClose,
  onSave,
  onResetToOriginal
}) => {
  const [mgmerCode, setMgmerCode] = useState('');
  const [date, setDate] = useState('');
  const [referencePyc, setReferencePyc] = useState('');
  const [system, setSystem] = useState('');
  const [receivingParty, setReceivingParty] = useState('');
  const [deliveringPartyVi, setDeliveringPartyVi] = useState('');
  const [deliveringPartyEn, setDeliveringPartyEn] = useState('');
  const [notes, setNotes] = useState('');
  const [signerSubcontractor, setSignerSubcontractor] = useState(MGMER_DEFAULT_SIGNER_SUBCONTRACTOR);
  const [signerConsortium, setSignerConsortium] = useState(MGMER_DEFAULT_SIGNER_CONSORTIUM);
  const [signerPtscLp, setSignerPtscLp] = useState(MGMER_DEFAULT_SIGNER_PTSC_LP);
  const [signerOwner, setSignerOwner] = useState(MGMER_DEFAULT_SIGNER_OWNER);
  const [items, setItems] = useState<MgmerItemDetail[]>([]);

  const [itemSearch, setItemSearch] = useState('');
  const [itemPage, setItemPage] = useState(1);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (!isOpen || !record) return;
    setMgmerCode(record.mgmerCode || '');
    setDate(record.date || '');
    setReferencePyc(record.referencePyc || '');
    setSystem(record.system || '');
    setReceivingParty(record.receivingParty || '');
    setDeliveringPartyVi(record.deliveringPartyVi || '');
    setDeliveringPartyEn(record.deliveringPartyEn || '');
    setNotes(record.notes || '');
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
    setItems(record.items.map((it) => ({ ...it })));
    setItemSearch('');
    setItemPage(1);
    setErrorMsg('');
    setConfirmReset(false);
    setIsSaving(false);
  }, [isOpen, record]);

  const indexedItems = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(itemSearch);
    const out: Array<{ item: MgmerItemDetail; realIdx: number }> = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (searchTerms) {
        const hit =
          matchesSearchField(it.drawingNo, searchTerms) ||
          matchesSearchField(it.materialCode, searchTerms) ||
          matchesSearchField(it.materialName, searchTerms) ||
          matchesSearchField(it.packageNo, searchTerms) ||
          matchesSearchField(it.unit, searchTerms) ||
          matchesSearchField(it.quality, searchTerms) ||
          matchesSearchField(it.remark, searchTerms);
        if (!hit) continue;
      }
      out.push({ item: it, realIdx: i });
    }
    return out;
  }, [items, itemSearch]);

  const totalPages = Math.max(1, Math.ceil(indexedItems.length / EDIT_PAGE_SIZE));
  const safePage = Math.min(itemPage, totalPages);
  const visibleRows = useMemo(() => {
    const start = (safePage - 1) * EDIT_PAGE_SIZE;
    return indexedItems.slice(start, start + EDIT_PAGE_SIZE);
  }, [indexedItems, safePage]);

  const totalQty = useMemo(
    () => roundQty(items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0)),
    [items]
  );

  if (!isOpen || !record || !isAdmin) return null;

  const updateItemField = <K extends keyof MgmerItemDetail>(
    realIdx: number,
    field: K,
    value: MgmerItemDetail[K]
  ) => {
    setItems((prev) => {
      const next = [...prev];
      if (!next[realIdx]) return prev;
      next[realIdx] = { ...next[realIdx], [field]: value };
      return next;
    });
  };

  const handleAddRow = () => {
    const newRow: MgmerItemDetail = {
      id: `mgmer-manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      drawingNo: '',
      materialCode: '',
      materialName: '',
      packageNo: '',
      unit: 'Pcs',
      quantity: 1,
      weightKg: 0,
      quality: '',
      remark: '',
      sourceIssueCode: record.sourceReceipts[0]?.issueCode || ''
    };
    setItems((prev) => {
      const next = [...prev, newRow];
      setItemSearch('');
      setItemPage(Math.max(1, Math.ceil(next.length / EDIT_PAGE_SIZE)));
      return next;
    });
  };

  const handleDeleteRow = (realIdx: number) => {
    setItems((prev) => prev.filter((_, i) => i !== realIdx));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || isSaving) return;

    const cleanCode = mgmerCode.trim();
    if (!cleanCode) {
      setErrorMsg('Số phiếu MGMER không được để trống.');
      return;
    }

    for (let i = 0; i < items.length; i++) {
      const qVal = Number(items[i].quantity);
      if (!Number.isFinite(qVal) || qVal < 0) {
        setErrorMsg(`Dòng vật tư #${i + 1} có số lượng không hợp lệ (phải >= 0).`);
        return;
      }
    }

    setErrorMsg('');
    setIsSaving(true);
    try {
      const now = Date.now();
      const override: MgmerOverride = {
        pycGroupKey: record.pycGroupKey,
        mgmerCode: cleanCode,
        referencePyc: referencePyc.trim() || record.referencePyc,
        system: system.trim(),
        date: date.trim() || record.date,
        receivingParty: receivingParty.trim() || record.receivingParty,
        deliveringPartyVi: deliveringPartyVi.trim() || record.deliveringPartyVi,
        deliveringPartyEn: deliveringPartyEn.trim() || record.deliveringPartyEn,
        notes: notes.trim(),
        signerSubcontractor: signerSubcontractor.trim(),
        signerConsortium: signerConsortium.trim(),
        signerPtscLp: signerPtscLp.trim(),
        signerOwner: signerOwner.trim(),
        items: items.map((it, idx) => ({
          ...it,
          id: it.id || `mgmer-item-${record.pycGroupKey}-${idx}`,
          drawingNo: it.drawingNo.trim(),
          materialCode: it.materialCode.trim(),
          materialName: it.materialName.trim(),
          packageNo: it.packageNo.trim(),
          unit: it.unit.trim() || 'Pcs',
          quantity: roundQty(Number(it.quantity) || 0),
          weightKg: Math.round((Number(it.weightKg) || 0) * 100) / 100,
          quality: it.quality.trim(),
          remark: it.remark.trim()
        })),
        deleted: false,
        lastEditedBy: editorName || 'Admin',
        lastEditedAt: new Date(now).toISOString(),
        updatedAt: now
      };
      await onSave(override);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu thay đổi phiếu MGMER.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmReset = async () => {
    if (!onResetToOriginal || isSaving) return;
    setIsSaving(true);
    try {
      await onResetToOriginal(record.pycGroupKey);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể khôi phục dữ liệu gốc.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-slate-900/65 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
      <ModalGuard title={`Chỉnh Sửa Phiếu MGMER: ${record.mgmerCode}`} onClose={onClose} />

      <form
        onSubmit={handleSubmit}
        className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[95vw] 2xl:max-w-[1640px] max-h-[93dvh] flex flex-col overflow-hidden animate-in zoom-in-95"
      >
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-gradient-to-r from-amber-50/90 to-slate-50 flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2.5 bg-amber-100 text-amber-700 rounded-xl shrink-0">
              <Pencil className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-extrabold text-slate-900 text-sm sm:text-base truncate">
                  Chỉnh Sửa Phiếu MGMER:{' '}
                  <span className="font-mono text-rose-700" data-user-content="true">
                    {record.mgmerCode}
                  </span>
                </h3>
                <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-bold">
                  Quyền Admin
                </span>
                {record.isEdited && (
                  <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200 text-[11px] font-semibold">
                    Đang dùng bản đã chỉnh sửa
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Điều chỉnh thông tin biên bản, danh mục vật tư và chữ ký theo thực tế bàn giao (không làm thay đổi tồn kho phiếu xuất gốc).
              </p>
            </div>
          </div>
          <ModalCloseButton onClick={onClose} />
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6 space-y-5">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Section 1: Header & Signer Metadata */}
          <div className="bg-slate-50/80 rounded-2xl border border-slate-200 p-4 space-y-3.5">
            <div className="text-xs font-bold text-slate-800 uppercase tracking-wide">
              1. Thông tin chung &amp; Các bên ký nhận
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Số Phiếu MGMER (Số/No) <span className="text-rose-600">*</span>
                </label>
                <input
                  type="text"
                  value={mgmerCode}
                  onChange={(e) => setMgmerCode(e.target.value)}
                  maxLength={200}
                  required
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Ngày lập biên bản
                </label>
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Tài liệu tham chiếu (Số PYC)
                </label>
                <input
                  type="text"
                  value={referencePyc}
                  onChange={(e) => setReferencePyc(e.target.value)}
                  maxLength={200}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Hạng mục / System
                </label>
                <input
                  type="text"
                  value={system}
                  onChange={(e) => setSystem(e.target.value)}
                  maxLength={200}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div className="lg:col-span-2">
                <label className="block font-semibold text-slate-600 mb-1">
                  Đơn vị tiếp nhận / Receiving Party
                </label>
                <input
                  type="text"
                  value={receivingParty}
                  onChange={(e) => setReceivingParty(e.target.value)}
                  maxLength={300}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Đơn vị bàn giao (Tiếng Việt)
                </label>
                <input
                  type="text"
                  value={deliveringPartyVi}
                  onChange={(e) => setDeliveringPartyVi(e.target.value)}
                  maxLength={300}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Delivering Party (English)
                </label>
                <input
                  type="text"
                  value={deliveringPartyEn}
                  onChange={(e) => setDeliveringPartyEn(e.target.value)}
                  maxLength={300}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Người ký 1 (PTSC Quảng Ngãi)
                </label>
                <input
                  type="text"
                  value={signerSubcontractor}
                  onChange={(e) => setSignerSubcontractor(e.target.value)}
                  maxLength={160}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Người ký 2 (Liên danh T08)
                </label>
                <input
                  type="text"
                  value={signerConsortium}
                  onChange={(e) => setSignerConsortium(e.target.value)}
                  maxLength={160}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Người ký 3 (PTSC Long Phú)
                </label>
                <input
                  type="text"
                  value={signerPtscLp}
                  onChange={(e) => setSignerPtscLp(e.target.value)}
                  maxLength={160}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  Người ký 4 (Chủ đầu tư / Tư vấn CĐT)
                </label>
                <input
                  type="text"
                  value={signerOwner}
                  onChange={(e) => setSignerOwner(e.target.value)}
                  maxLength={160}
                  placeholder="Để trống nếu ký tay"
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none"
                />
              </div>

              <div className="sm:col-span-2 lg:col-span-4">
                <label className="block font-semibold text-slate-600 mb-1">
                  Ghi chú / Remark (cuối biên bản)
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  maxLength={2000}
                  placeholder="Nhập ghi chú thực tế tại hiện trường (nếu có)..."
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-none resize-y"
                />
              </div>
            </div>
          </div>

          {/* Section 2: Editable Line Items */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div>
                <div className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                  2. Chi tiết hàng hóa, vật tư, thiết bị ({items.length.toLocaleString('vi-VN')} dòng • Tổng SL:{' '}
                  <span className="font-mono text-rose-700">
                    {totalQty.toLocaleString('en-US', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2
                    })}
                  </span>
                  )
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full sm:w-72">
                  <SmoothInput
                    type="text"
                    data-quick-search="modal"
                    value={itemSearch}
                    onValueChange={(val) => {
                      setItemSearch(val);
                      setItemPage(1);
                    }}
                    placeholder="Lọc nhanh Bản vẽ, Mã VT, Diễn giải, Kiện..."
                    className="w-full pl-8 pr-7 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:ring-2 focus:ring-amber-500 outline-none"
                  />
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                  {itemSearch && (
                    <button
                      type="button"
                      onClick={() => setItemSearch('')}
                      className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleAddRow}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Thêm dòng vật tư</span>
                </button>
              </div>
            </div>

            <div className="border border-slate-200 rounded-2xl overflow-clip bg-white">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1120px] text-left text-xs">
                  <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="p-2 w-10 text-center">STT</th>
                      <th className="p-2 w-[17%]">Bản vẽ số (Drawing No)</th>
                      <th className="p-2 w-[13%]">Mã vật tư</th>
                      <th className="p-2 w-[23%]">Diễn giải (Descriptions)</th>
                      <th className="p-2 w-[9%]">Mã kiện</th>
                      <th className="p-2 w-[7%] text-center">ĐVT</th>
                      <th className="p-2 w-[9%] text-right">Số lượng</th>
                      <th className="p-2 w-[9%]">Chất lượng</th>
                      <th className="p-2 w-[11%]">Ghi chú</th>
                      <th className="p-2 w-10 text-center">Xóa</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visibleRows.length === 0 ? (
                      <tr>
                        <td colSpan={10} className="p-8 text-center text-slate-400">
                          {items.length === 0
                            ? 'Chưa có dòng vật tư nào. Nhấn "Thêm dòng vật tư" để bổ sung.'
                            : 'Không tìm thấy dòng vật tư phù hợp từ khóa lọc.'}
                        </td>
                      </tr>
                    ) : (
                      visibleRows.map(({ item, realIdx }) => (
                        <tr key={item.id || realIdx} className="hover:bg-amber-50/30">
                          <td className="p-1.5 text-center font-mono text-slate-400">
                            {realIdx + 1}
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.drawingNo}
                              onChange={(e) =>
                                updateItemField(realIdx, 'drawingNo', e.target.value)
                              }
                              maxLength={300}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-xs focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.materialCode}
                              onChange={(e) =>
                                updateItemField(realIdx, 'materialCode', e.target.value)
                              }
                              maxLength={200}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-xs font-semibold text-blue-700 focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.materialName}
                              onChange={(e) =>
                                updateItemField(realIdx, 'materialName', e.target.value)
                              }
                              maxLength={500}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.packageNo}
                              onChange={(e) =>
                                updateItemField(realIdx, 'packageNo', e.target.value)
                              }
                              maxLength={160}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-xs text-center focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.unit}
                              onChange={(e) =>
                                updateItemField(realIdx, 'unit', e.target.value)
                              }
                              maxLength={64}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-center focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="number"
                              step="any"
                              min="0"
                              value={item.quantity}
                              onChange={(e) =>
                                updateItemField(
                                  realIdx,
                                  'quantity',
                                  e.target.value === '' ? 0 : Number(e.target.value)
                                )
                              }
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg font-mono font-bold text-xs text-right tabular-nums focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.quality}
                              onChange={(e) =>
                                updateItemField(realIdx, 'quality', e.target.value)
                              }
                              maxLength={160}
                              placeholder="Vd: Đạt / Good"
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-center focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={item.remark}
                              onChange={(e) =>
                                updateItemField(realIdx, 'remark', e.target.value)
                              }
                              maxLength={500}
                              className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs focus:ring-1 focus:ring-amber-500 focus:border-amber-500 outline-none"
                            />
                          </td>
                          <td className="p-1.5 text-center">
                            <button
                              type="button"
                              onClick={() => handleDeleteRow(realIdx)}
                              className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 transition"
                              title="Xóa dòng vật tư này"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {indexedItems.length > EDIT_PAGE_SIZE && (
                <PaginationBar
                  currentPage={safePage}
                  totalItems={indexedItems.length}
                  pageSize={EDIT_PAGE_SIZE}
                  onPageChange={setItemPage}
                  onPageSizeChange={() => {}}
                />
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {record.isEdited && onResetToOriginal && !confirmReset && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Khôi phục dữ liệu gốc từ phiếu xuất</span>
              </button>
            )}
            {confirmReset && (
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-xs">
                <span className="text-rose-800 font-semibold">
                  Khôi phục về bản tự động ban đầu?
                </span>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleConfirmReset}
                  className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold"
                >
                  Xác nhận
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setConfirmReset(false)}
                  className="px-2 py-1 rounded-lg bg-white border border-slate-300 text-slate-700 font-medium"
                >
                  Hủy
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold transition"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white text-xs font-bold shadow-sm transition"
            >
              {isSaving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Save className="w-4 h-4" />
              )}
              <span>{isSaving ? 'Đang lưu...' : 'Lưu Thay Đổi MGMER'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
