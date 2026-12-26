-- Отмена продажи букета (аудит 26.12). Проданный букет возвращается на витрину только вместе с отменой своей продажи:
-- тем же пакетом, после того как stock_sales.status стал 'reversed'. Кнопка «На витрину» со старого экрана
-- по-прежнему не вернёт проданный букет (CODE-1, миграция 0015). Данные не меняются.
DROP TRIGGER IF EXISTS stock_bouquets_transition;
CREATE TRIGGER stock_bouquets_transition BEFORE UPDATE OF status ON stock_bouquets
WHEN NOT (
     (OLD.status IN ('assembled','on_showcase') AND NEW.status IN ('on_showcase','sold','disassembled','written_off','cancelled') AND NEW.status <> OLD.status)
  OR (OLD.status = 'sold' AND NEW.status = 'on_showcase' AND EXISTS (SELECT 1 FROM stock_sales s WHERE s.id = OLD.sale_id AND s.status = 'reversed')))
BEGIN SELECT RAISE(ABORT, 'stock: букет уже продан, разобран или списан'); END;
