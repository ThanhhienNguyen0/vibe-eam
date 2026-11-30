-- #141: Starter-Texte der Viewpoints mit echten Umlauten statt Umschreibungen ("ue", "ae").
-- Nur exakt unveränderte Startertexte werden ersetzt; selbst bearbeitete Texte bleiben unangetastet.
UPDATE "Viewpoint" SET "purpose" = 'Schnelle Übersicht über geschäftskritische Architekturteile.'
  WHERE "purpose" = 'Schnelle Uebersicht ueber geschaeftskritische Architekturteile.';
UPDATE "Viewpoint" SET "purpose" = 'Geschäftsprozesse, Capabilities und unterstützende Anwendungen verstehen.'
  WHERE "purpose" = 'Geschaeftsprozesse, Capabilities und unterstuetzende Anwendungen verstehen.';
UPDATE "Viewpoint" SET "purpose" = 'Vollständige Sicht für Architekt:innen.'
  WHERE "purpose" = 'Vollstaendige Sicht fuer Architekt:innen.';
