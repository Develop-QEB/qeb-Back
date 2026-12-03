-- Jos 2026-12-01 (Asana #1216760439486661)
-- Fase 2: modelo de "carpetas"/clasificaciones para Prueba de Color + Revision
-- Anticipada. Agrega 2 tablas nuevas y 1 columna FK en pruebas_color.
--
-- Retrocompat total: pruebas existentes se quedan con carpeta_id = NULL y el
-- codigo las trata con el flujo viejo. Las nuevas pruebas vienen con
-- carpeta_id poblado. NO se migran pruebas viejas (acuerdo con Akary).
--
-- Aplicar en CADA base por separado. OJO: el .env local y los scripts de este
-- folder apuntan a la BD de pruebas, que NO es la que usa el servidor de stage.
--   * BD de pruebas (.env local / dev): aplicado 2026-12-01 (Akary)
--   * BD de stage (api-stage):          aplicado 2026-12-03 (Akary). Hasta ese
--     día stage fallaba al listar (500) y al crear solicitudes (400).
--   * release y main:                   pendiente (Mario)

-- 1) Tabla principal: la "carpeta" (clasificacion) por articulo unico.
CREATE TABLE IF NOT EXISTS `prueba_color_carpeta` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `propuesta_id` INT NOT NULL,
  `tipo` VARCHAR(25) NOT NULL DEFAULT 'prueba_color',
  `nombre_articulo` VARCHAR(255) NOT NULL,
  `enlace_cliente` VARCHAR(1000) NULL,
  `enlace_interno` VARCHAR(1000) NULL,
  `solicitud_batch_id` VARCHAR(64) NULL,
  `tarea_revision_id` INT NULL,
  `estatus` VARCHAR(25) NOT NULL DEFAULT 'pendiente',
  `created_by` INT NOT NULL,
  `created_by_nombre` VARCHAR(255) NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME NULL,
  PRIMARY KEY (`id`),
  INDEX `idx_carpeta_propuesta_tipo` (`propuesta_id`, `tipo`),
  INDEX `idx_carpeta_tarea_revision` (`tarea_revision_id`),
  INDEX `idx_carpeta_solicitud_batch` (`solicitud_batch_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2) Tabla M:N: circuitos (solicitudCaras.id) que pertenecen a cada carpeta.
CREATE TABLE IF NOT EXISTS `prueba_color_carpeta_circuito` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `carpeta_id` INT NOT NULL,
  `sc_id` INT NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_carpeta_sc` (`carpeta_id`, `sc_id`),
  INDEX `idx_carpeta_circuito_sc` (`sc_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3) Backfill de columnas previas que algunos ambientes pueden no tener aun.
-- Jos 2026-12-01: stage no tenia tarea_revision_id (commit 2026-11-27 aun no
-- aplicado como ALTER). Lo garantizamos aqui de forma idempotente antes de
-- agregar carpeta_id (que va "AFTER tarea_revision_id").
SET @col_trev := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pruebas_color' AND COLUMN_NAME = 'tarea_revision_id'
);
SET @sql := IF(@col_trev = 0,
  'ALTER TABLE `pruebas_color` ADD COLUMN `tarea_revision_id` INT NULL AFTER `version`',
  'SELECT ''tarea_revision_id already exists'' AS msg'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx_trev := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pruebas_color' AND INDEX_NAME = 'idx_pc_tarea_revision'
);
SET @sql := IF(@idx_trev = 0,
  'CREATE INDEX `idx_pc_tarea_revision` ON `pruebas_color` (`tarea_revision_id`)',
  'SELECT ''idx_pc_tarea_revision already exists'' AS msg'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4) Columna nueva en pruebas_color: FK a la carpeta. Null = legacy.
-- Idempotente: checamos si la columna ya existe (algunos MySQL < 8 no
-- soportan `IF NOT EXISTS` en ADD COLUMN).
SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pruebas_color' AND COLUMN_NAME = 'carpeta_id'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE `pruebas_color` ADD COLUMN `carpeta_id` INT NULL AFTER `tarea_revision_id`',
  'SELECT ''carpeta_id already exists'' AS msg'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5) Index para query por carpeta.
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pruebas_color' AND INDEX_NAME = 'idx_pc_carpeta'
);
SET @sql := IF(@idx_exists = 0,
  'CREATE INDEX `idx_pc_carpeta` ON `pruebas_color` (`carpeta_id`)',
  'SELECT ''idx_pc_carpeta already exists'' AS msg'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
