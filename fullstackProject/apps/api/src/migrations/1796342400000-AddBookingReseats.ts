import {
  DefaultNamingStrategy,
  MigrationInterface,
  QueryRunner,
  Table,
  TableForeignKey,
  TableIndex,
} from "typeorm";

/**
 * Пересадка в рамках сеанса (этап 45): подтверждённая бронь меняет
 * места того же сеанса, чек не трогается.
 *
 * booking_reseats — запрос пересадки: нормализованный состав мест
 * from_seats / to_seats (jsonb, того же размера) и сеанс-рамка
 * session_id. Статусная машина: PENDING → SETTLED (бронь пересажена:
 * места и занятость переключены, освободившиеся ушли листу ожидания)
 * | FAILED (места успели занять между запросом и вердиктом — бронь
 * остаётся на прежних). Денежных колонок нет: цена места в сеансе
 * едина, чек зафиксирован при оплате — пересадка безденежна.
 * Идемпотентность ределивери — по статусу строки. Индекс по
 * booking_id — история пересадок брони и гвард «один PENDING на
 * бронь» (гонку двух запросов решает проверка в транзакции).
 */
export class AddBookingReseats1796342400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.createTable(
      new Table({
        name: "booking_reseats",
        columns: [
          { name: "id", type: "uuid", isPrimary: true, default: "gen_random_uuid()" },
          { name: "booking_id", type: "uuid" },
          { name: "session_id", type: "uuid" },
          { name: "from_seats", type: "jsonb" },
          { name: "to_seats", type: "jsonb" },
          { name: "status", type: "varchar", length: "24", default: "'PENDING'" },
          { name: "message", type: "text", isNullable: true },
          { name: "processed_by", type: "varchar", length: "64", isNullable: true },
          { name: "processed_at", type: "timestamptz", isNullable: true },
          { name: "created_at", type: "timestamp", default: "now()" },
        ],
        foreignKeys: [
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_reseats",
              ["booking_id"],
              "bookings",
              ["id"],
            ),
            columnNames: ["booking_id"],
            referencedTableName: "bookings",
            referencedColumnNames: ["id"],
          }),
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_reseats",
              ["session_id"],
              "sessions",
              ["id"],
            ),
            columnNames: ["session_id"],
            referencedTableName: "sessions",
            referencedColumnNames: ["id"],
          }),
        ],
      }),
    );

    // история пересадок брони + гвард одного PENDING на бронь
    await queryRunner.createIndex(
      "booking_reseats",
      new TableIndex({
        name: naming.indexName("booking_reseats", ["booking_id"]),
        columnNames: ["booking_id"],
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.dropIndex(
      "booking_reseats",
      naming.indexName("booking_reseats", ["booking_id"]),
    );
    await queryRunner.dropTable("booking_reseats");
  }
}
