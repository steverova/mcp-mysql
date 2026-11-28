-- Seed for the live tests (test/live.mjs).
-- The mysql image already creates the mcp_test database and the mcp user.
USE mcp_test;

CREATE TABLE clientes (
  id INT PRIMARY KEY AUTO_INCREMENT,
  nombre VARCHAR(100) NOT NULL,
  email VARCHAR(150) NULL,
  creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO clientes (nombre, email) VALUES
  ('Ana', 'ana@example.com'),
  ('Luis', 'luis@example.com');
