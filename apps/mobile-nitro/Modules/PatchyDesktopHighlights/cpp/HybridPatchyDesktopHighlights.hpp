#pragma once

#include <PatchyDesktopHighlights/HybridPatchyDesktopHighlightsSpec.hpp>

namespace margelo::nitro::app::patchydesktophighlights {

class HybridPatchyDesktopHighlights : public HybridPatchyDesktopHighlightsSpec {
public:
  HybridPatchyDesktopHighlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::patchydesktophighlights
