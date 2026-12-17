import {
  DefaultNamingStrategy,
  MigrationInterface,
  QueryRunner,
  Table,
  TableForeignKey,
  TableIndex,
} from "typeorm";

/**
 * Дополнение брони местами того же сеанса (этап 47): подтверждённая
 * бронь добавляет места, чек растёт на доплату «картой».
 *
 * booking_extends — запрос дополнения: нормализованный состав мест
 * from_seats / add_seats (jsonb, без пересечения) и сеанс-рамка
 * session_id; доплата pay_rub (integer) — цена места сеанса ×
 * добавляемые места, её проводит «банк» Go-воркера. Статусная машина:
 * PENDING → SETTLED (бронь дополнена: состав, занятость и чек выросли)
 * | FAILED («банк» отказал или места успели занять между запросом и
 * вердиктом — бронь на прежнем составе, дополнение повторяется).
 * Идемпотентность ределивери — по статусу строки. Индекс по booking_id —
 * история дополнений брони и гвард «один PENDING на бронь» (гонку двух
 * запросов решает проверка в транзакции).
 */
export class AddBookingExtends1796428800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.createTable(
      new Table({
        name: "booking_extends",
        columns: [
          { name: "id", type: "uuid", isPrimary: true, default: "gen_random_uuid()" },
          { name: "booking_id", type: "uuid" },
          { name: "session_id", type: "uuid" },
          { name: "from_seats", type: "jsonb" },
          { name: "add_seats", type: "jsonb" },
          { name: "pay_rub", type: "integer" },
          { name: "status", type: "varchar", length: "24", default: "'PENDING'" },
          { name: "message", type: "text", isNullable: true },
          { name: "processed_by", type: "varchar", length: "64", isNullable: true },
          { name: "processed_at", type: "timestamptz", isNullable: true },
          { name: "created_at", type: "timestamp", default: "now()" },
        ],
        foreignKeys: [
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_extends",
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
              "booking_extends",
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

    // история дополнений брони + гвард одного PENDING на бронь
    await queryRunner.createIndex(
      "booking_extends",
      new TableIndex({
        name: naming.indexName("booking_extends", ["booking_id"]),
        columnNames: ["booking_id"],
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.dropIndex(
      "booking_extends",
      naming.indexName("booking_extends", ["booking_id"]),
    );
    await queryRunner.dropTable("booking_extends");
  }
}
