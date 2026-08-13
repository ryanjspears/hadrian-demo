// Axis feed-rate limiting for the 5-axis cell controller.
//
// Deliberately small: the fixtures exist to exercise the policy engine, not to
// be a real motion controller. What matters is that the project shape is
// detectable (CMake + C++ + cross-compiled firmware target).

#include <algorithm>
#include <cstdint>

namespace hadrian::motion {

struct AxisLimits {
  double max_feed_mm_per_min;
  double max_accel_mm_per_s2;
};

/// Clamp a commanded feed rate to the axis envelope.
double clamp_feed(double commanded_mm_per_min, const AxisLimits &limits) {
  return std::clamp(commanded_mm_per_min, 0.0, limits.max_feed_mm_per_min);
}

}  // namespace hadrian::motion

int main() { return 0; }
