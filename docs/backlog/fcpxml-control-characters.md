# Control characters in FCPXML text

`escapeXml` escapes only markup characters, so a text clip whose text holds a control character XML forbids (U+0000–U+001F other than tab, newline and carriage return) writes an FCPXML file that Final Cut Pro and Resolve can't parse. Font family names already refuse control characters; drop or refuse them in text too, at the schema or in the writer.
