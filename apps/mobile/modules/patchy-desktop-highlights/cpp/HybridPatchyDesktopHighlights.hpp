#pragma once

#include "HybridPatchyDesktopHighlightsSpec.hpp"

namespace margelo::nitro::patchydesktophighlights {

class HybridPatchyDesktopHighlights : public HybridPatchyDesktopHighlightsSpec {
public:
  HybridPatchyDesktopHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::patchydesktophighlights
