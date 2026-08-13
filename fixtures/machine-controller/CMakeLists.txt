cmake_minimum_required(VERSION 3.25)
project(machine_controller C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

option(TARGET_MCU "Target microcontroller" "stm32h7")

add_executable(machine_controller
  src/motion_control.cpp
)

target_compile_options(machine_controller PRIVATE -Wall -Wextra -Werror)

enable_testing()
add_subdirectory(tests)
