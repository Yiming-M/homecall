import Foundation

/// A text from Resources/<lang>.lproj/Localizable.strings, generated from web/src/i18n (the only source of texts) by
/// scripts/gen-apple-strings.mjs. `{name}` placeholders are filled from `params`.
func L(_ key: String, _ params: [String: String] = [:]) -> String {
  var text = Bundle.main.localizedString(forKey: key, value: nil, table: nil)
  for (name, value) in params { text = text.replacingOccurrences(of: "{\(name)}", with: value) }
  return text
}
