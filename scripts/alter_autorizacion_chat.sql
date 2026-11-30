-- Jos 2026-11-30 — Chat de Autorizaciones DG/DCM (Asana #1220488881277680).
-- Aplicar en TODOS los ambientes (stage, dev, release, main) antes de deployar.

CREATE TABLE IF NOT EXISTS `autorizacion_chat` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `idquote` VARCHAR(255) NOT NULL,
  `solicitud_id` INT NULL,
  `usuario_id` INT NOT NULL,
  `usuario_nombre` VARCHAR(255) NOT NULL,
  `es_sistema` BOOLEAN NOT NULL DEFAULT FALSE,
  `mensaje` TEXT NULL,
  `archivo_url` VARCHAR(500) NULL,
  `archivo_nombre` VARCHAR(255) NULL,
  `archivo_tipo` VARCHAR(255) NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `autorizacion_chat_idquote_idx` (`idquote`),
  INDEX `autorizacion_chat_solicitud_id_idx` (`solicitud_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `autorizacion_chat_vistas` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `idquote` VARCHAR(255) NOT NULL,
  `usuario_id` INT NOT NULL,
  `ultimo_mensaje_leido_id` INT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `autorizacion_chat_vistas_idquote_usuario_id_key` (`idquote`, `usuario_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
