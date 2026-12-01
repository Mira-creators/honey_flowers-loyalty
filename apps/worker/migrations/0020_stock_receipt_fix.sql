-- 0020 (чат «A. Склад», A3): исправление прихода, пока из него ничего не взяли.
-- Новый приход ссылается на исправленный; старый отменяется сторно в том же пакете (receipts.ts correctReceipt).
ALTER TABLE stock_docs ADD COLUMN replaces_doc_id TEXT REFERENCES stock_docs(id);
CREATE UNIQUE INDEX stock_docs_replaces_uq ON stock_docs (replaces_doc_id) WHERE replaces_doc_id IS NOT NULL;  -- исправить можно один раз
-- ссылка неизменна, как и остальные поля заголовка (stock_docs_guard её не знает: столбец новый)
CREATE TRIGGER stock_docs_replaces_guard BEFORE UPDATE OF replaces_doc_id ON stock_docs
WHEN NEW.replaces_doc_id IS NOT OLD.replaces_doc_id
BEGIN SELECT RAISE(ABORT, 'stock: недопустимое изменение документа'); END;
