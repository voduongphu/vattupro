import { startTransition, useEffect, useState } from 'react';

/**
 * Trì hoãn cập nhật bộ lọc tìm kiếm nhẹ (~90ms) trong startTransition để việc gõ phím
 * không bị chặn bởi thao tác lọc/sắp xếp danh sách lớn; xóa về rỗng sẽ phản hồi ngay.
 */
export function useSmoothSearch(value: string, delayMs = 90): string {
  const [smoothed, setSmoothed] = useState(value);

  useEffect(() => {
    if (value === smoothed) return;
    if (value === '') {
      startTransition(() => {
        setSmoothed('');
      });
      return;
    }
    const timer = window.setTimeout(() => {
      startTransition(() => {
        setSmoothed(value);
      });
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs, smoothed]);

  return smoothed;
}
