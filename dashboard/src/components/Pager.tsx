import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface PagerProps {
  page: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}

export function Pager({ page, pageSize, total, onChange }: PagerProps) {
  const { t } = useTranslation();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return (
    <nav className="pager" aria-label={t('common.pageOf', { page: page + 1, pages })}>
      <button type="button" className="btn-secondary" disabled={page === 0} onClick={() => onChange(page - 1)}>
        <ChevronLeft size={16} aria-hidden="true" /> {t('common.previous')}
      </button>
      <span>{t('common.pageOf', { page: page + 1, pages })}</span>
      <button type="button" className="btn-secondary" disabled={page + 1 >= pages} onClick={() => onChange(page + 1)}>
        {t('common.next')} <ChevronRight size={16} aria-hidden="true" />
      </button>
    </nav>
  );
}
