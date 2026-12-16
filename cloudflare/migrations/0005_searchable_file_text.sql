ALTER TABLE mirror_assets ADD COLUMN extracted_text TEXT NOT NULL DEFAULT '';
CREATE VIRTUAL TABLE IF NOT EXISTS mirror_search_fts USING fts5(
  record_id UNINDEXED,
  document_id UNINDEXED,
  kind UNINDEXED,
  title,
  description,
  content_text,
  file_name,
  extracted_text,
  tokenize='unicode61 remove_diacritics 2'
);
INSERT INTO mirror_search_fts(record_id,document_id,kind,title,description,content_text,file_name,extracted_text)
SELECT 'document:'||id,id,'document',title,description,content_text,'','' FROM mirror_documents;
INSERT INTO mirror_search_fts(record_id,document_id,kind,title,description,content_text,file_name,extracted_text)
SELECT 'asset:'||id,document_id,'asset','','','',file_name,extracted_text FROM mirror_assets;
